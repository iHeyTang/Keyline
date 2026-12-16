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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

test("a2ui.css prevents flex child crushing inside Columns and scroll containers", () => {
  const css = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");

  // Non-grow blocks inside Columns and Card bodies must keep flex-shrink: 0
  assert.match(
    css,
    /:is\(\.a2ui-col,\s*\.a2ui-card-body\)\s*>\s*:is\([\s\S]*?\.a2ui-row[\s\S]*?\.a2ui-card[\s\S]*?\.a2ui-collapsible[\s\S]*?\.a2ui-chart-card[\s\S]*?\):not\(\.a2ui-grow\)[\s\S]*?\{[^}]*flex-shrink:\s*0/s,
  );

  // Scrollable vertical containers never shrink direct children and keep grow children at natural content basis
  assert.match(
    css,
    /\.a2ui-col\.a2ui-scroll\s*>\s*\*,\s*\.a2ui-card-body\.a2ui-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/s,
  );
  assert.match(
    css,
    /\.a2ui-col\.a2ui-scroll\s*>\s*:is\(\.a2ui-grow,[^)]+\),\s*\.a2ui-card-body\.a2ui-scroll\s*>\s*:is\(\.a2ui-grow,[^)]+\)\s*\{[^}]*flex:\s*1\s+0\s+auto/s,
  );
});

test("inline mini-window and host tool frames provide fallback vertical scrolling while keeping split panes intact", () => {
  const a2uiCss = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");
  const wsCss = readFileSync(path.join(REPO_ROOT, "src/panels/tools-workspace.css"), "utf8");

  // Split layout stays overflow: hidden (panes scroll internally), while panel & compact mini-windows scroll vertically
  assert.match(a2uiCss, /\.a2ui-tool-win\[data-layout="split"\]\s+\.a2ui-tool-win-body\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(a2uiCss, /\.a2ui-tool-win\[data-layout="panel"\]\s+\.a2ui-tool-win-body\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(a2uiCss, /\.a2ui-tool-win\[data-layout="compact"\]\s+\.a2ui-tool-win-body\s*\{[^}]*max-height:[^;]+;[^}]*overflow-y:\s*auto/s);

  // When a panel surface omits internal .a2ui-scroll, .a2ui-root sizes to content without shrinking so the host scrolls cleanly
  assert.match(
    a2uiCss,
    /\.a2ui-tool-win\[data-layout="panel"\]\s+\.a2ui-tool-win-body:not\(:has\(\.a2ui-scroll,[^)]+\)\)\s*>\s*\.a2ui-root\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*100%;[^}]*flex-shrink:\s*0/s,
  );
  assert.match(
    a2uiCss,
    /\.a2ui-tool-win\[data-layout="compact"\]\s+\.a2ui-root\[data-presentation="inline"\]\s*\{[^}]*height:\s*auto;[^}]*flex-shrink:\s*0/s,
  );

  // Compact vertical grow override stays scoped to vertical parents so horizontal Row grow children still expand
  assert.match(
    a2uiCss,
    /\.a2ui-tool-win\[data-layout="compact"\]\s+\.a2ui-root\[data-presentation="inline"\]\s+:is\(\.a2ui-col,\s*\.a2ui-surface,\s*\.a2ui-card-body\)\s*>\s*\.a2ui-grow\s*\{[^}]*flex:\s*0\s+0\s+auto/s,
  );

  // Pinned window, modal stage, conversation sidebar tool host, and Tools workspace frame allow fallback vertical scrolling
  const deskCss = readFileSync(path.join(REPO_ROOT, "src/panels/styles/desk-workspace-and-diff.css"), "utf8");
  assert.match(a2uiCss, /\.pinned-tool-body\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(a2uiCss, /\.a2ui-tool-modal-stage\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(wsCss, /\.tools-ws-a2ui-frame\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(deskCss, /\.pp-ws-tools-a2ui\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(
    deskCss,
    /\.pp-ws-tools-a2ui:not\(:has\(\.a2ui-scroll,[^)]+\)\)\s*>\s*\.a2ui-root\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*100%;[^}]*flex-shrink:\s*0/s,
  );
});

test("narrow containers wrap multi-card rows responsively and keep cards, badges, and tabs inside bounds", async (t) => {
  const a2uiCss = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");

  // Multi-card Row switches to responsive auto-fit grid so 4 KPI cards become 2x2 / 1x4 when narrow
  assert.match(
    a2uiCss,
    /\.a2ui-row:has\(>\s*\.a2ui-card\s*\+\s*\.a2ui-card\):not\(:has\(>\s*:not\(\.a2ui-card\)\)\)\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*172px\),\s*1fr\)\)/s,
  );

  // Card headers and nested rows wrap gracefully, cards clip stray horizontal overflow
  assert.match(a2uiCss, /\.a2ui-card\s*\{[^}]*overflow-x:\s*clip/s);
  assert.match(a2uiCss, /\.a2ui-card-head-row\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(a2uiCss, /\.a2ui-card\s+\.a2ui-row\s*\{[^}]*flex-wrap:\s*wrap/s);

  // Badges cannot pierce card borders; Tabs scroll horizontally instead of overflowing narrow panels
  assert.match(
    a2uiCss,
    /\.a2ui-badge\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/s,
  );
  assert.match(
    a2uiCss,
    /\.a2ui-tabs-wrap\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto/s,
  );

  // Verify KeylineA2UIRenderer emits matching class structure for a multi-card KPI Row inside a scrollable Column
  const externalUrlMap = new Map([
    ["react", pathToFileURL(requireFromRepo.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(requireFromRepo.resolve("react/jsx-runtime")).href],
    ["react-dom", pathToFileURL(requireFromRepo.resolve("react-dom")).href],
    ["react-markdown", pathToFileURL(path.join(REPO_ROOT, "node_modules/react-markdown/index.js")).href],
    ["remark-gfm", pathToFileURL(path.join(REPO_ROOT, "node_modules/remark-gfm/index.js")).href],
  ]);

  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/a2ui/KeylineA2UIRenderer.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "a2ui-layout-ssr-stubs",
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm)$/ }, (args) => ({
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
            return { contents: "", loader: "js" };
          });
        },
      },
    ],
  });

  const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-layout-ssr-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const bundlePath = path.join(tempDir, "renderer.mjs");
  writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
  const { KeylineA2UIRenderer } = await import(pathToFileURL(bundlePath).href);

  const surface = {
    surfaceId: "ga4-narrow-check",
    rootId: "root",
    layout: "panel",
    components: {
      root: { id: "root", type: "Column", children: ["tabs", "body"], gap: "sm", grow: true },
      tabs: {
        id: "tabs",
        type: "Tabs",
        value: "7d",
        options: [
          { value: "1d", label: "日 / 周" },
          { value: "7d", label: "近 7 天 (WAU)" },
          { value: "30d", label: "近 30 天 (MAU)" },
        ],
      },
      body: { id: "body", type: "Column", children: ["kpi_row"], gap: "md", scroll: true, grow: true },
      kpi_row: { id: "kpi_row", type: "Row", children: ["c1", "c2"], gap: "sm" },
      c1: { id: "c1", type: "Card", children: ["c1_head"], grow: true },
      c1_head: { id: "c1_head", type: "Row", children: ["c1_lbl", "c1_badge"], justify: "between" },
      c1_lbl: { id: "c1_lbl", type: "Text", text: "整体 DAU" },
      c1_badge: { id: "c1_badge", type: "Badge", label: "较上周二 +9.2%", tone: "ok" },
      c2: { id: "c2", type: "Card", children: ["c2_head"], grow: true },
      c2_head: { id: "c2_head", type: "Row", children: ["c2_lbl", "c2_badge"], justify: "between" },
      c2_lbl: { id: "c2_lbl", type: "Text", text: "移动端（去重）" },
      c2_badge: { id: "c2_badge", type: "Badge", label: "较上周二 +14.3%", tone: "ok" },
    },
    dataModel: {},
  };

  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );

  assert.match(html, /class="a2ui-tabs-wrap"/);
  assert.match(html, /class="a2ui-col a2ui-gap-md a2ui-pad-none a2ui-grow a2ui-scroll"/);
  assert.match(html, /class="a2ui-row a2ui-gap-sm a2ui-pad-none"><section class="a2ui-card a2ui-grow"/);
  assert.match(html, /class="a2ui-badge" data-tone="ok">较上周二 \+14\.3%<\/span>/);
});
