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
import { attachPathHover } from "./agent-chart-hover.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of [...(listeners.get(key) ?? [])]) fn(event);
    },
    listenerCount(type, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      return listeners.get(key)?.size ?? 0;
    },
  };
}

function createMockChartDom({ computedPosition = "static", rect = { left: 20, top: 400, width: 400, height: 244 } } = {}) {
  const win = createEventTarget();
  const canvasEvents = createEventTarget();
  const children = [];

  const canvas = {
    offsetWidth: rect.width,
    offsetHeight: rect.height,
    ownerDocument: { defaultView: win },
    getBoundingClientRect: () => rect,
    addEventListener: canvasEvents.addEventListener,
    removeEventListener: canvasEvents.removeEventListener,
    dispatch: canvasEvents.dispatch,
    listenerCount: canvasEvents.listenerCount,
  };

  const container = {
    style: { position: "" },
    children,
    querySelector(selector) {
      return selector === "canvas" ? canvas : null;
    },
    append(el) {
      children.push(el);
    },
  };

  const doc = {
    createElement(tag) {
      const attrs = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        className: "",
        hidden: false,
        style: {},
        removed: false,
        setAttribute(k, v) {
          attrs.set(k, v);
        },
        getAttribute(k) {
          return attrs.get(k);
        },
        remove() {
          el.removed = true;
          const idx = children.indexOf(el);
          if (idx >= 0) children.splice(idx, 1);
        },
      };
      return el;
    },
  };

  const view = {
    width: () => 340,
    height: () => 180,
    origin: () => [42, 12],
    data: () => [
      {
        items: [
          {
            role: "mark",
            marktype: "line",
            items: [
              { x: 100, y: 60, stroke: "#f58518", tooltip: { 日期: "11-22", 每日整体DAU: 620 } },
              { x: 220, y: 110, stroke: "#4c78a8", tooltip: { 日期: "12-01", "7日均线": 540 } },
            ],
          },
        ],
      },
    ],
  };

  return { win, canvas, container, doc, view, computedPosition };
}

test("attachPathHover anchors hover marker inside container and dismisses on scroll or blur", (t) => {
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  t.after(() => {
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  });

  const mock = createMockChartDom({ computedPosition: "static" });
  globalThis.document = mock.doc;
  globalThis.getComputedStyle = () => ({ position: mock.computedPosition });

  const calls = [];
  const detach = attachPathHover(mock.view, mock.container, 8, (event, value) => {
    calls.push({ event, value });
  });

  // Static containers automatically get position: relative as defense-in-depth
  assert.equal(mock.container.style.position, "relative");
  assert.equal(mock.container.children.length, 1);
  const marker = mock.container.children[0];
  assert.equal(marker.className, "agent-chart-hover-point");
  assert.equal(marker.hidden, true);

  // Move pointer near the orange point (canvas-local: x = 100 + 50 = 150, y = 60 + 20 = 80)
  mock.canvas.dispatch("pointermove", { clientX: 20 + 150, clientY: 400 + 80 });
  assert.equal(marker.hidden, false);
  assert.equal(marker.style.left, "150px");
  assert.equal(marker.style.top, "80px");
  assert.equal(marker.style.backgroundColor, "#f58518");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].value, { 日期: "11-22", 每日整体DAU: 620 });

  // Scrolling hides the marker and clears tooltip once (idempotent on repeated scrolls)
  mock.win.dispatch("scroll", {}, true);
  assert.equal(marker.hidden, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].event, null);
  assert.equal(calls[1].value, null);

  mock.win.dispatch("scroll", {}, true);
  assert.equal(calls.length, 2, "repeated scroll while hidden must not spam tooltip clear");

  // Re-hover then blur (e.g. screenshot or window switch) clears marker
  mock.canvas.dispatch("pointermove", { clientX: 20 + 270, clientY: 400 + 130 });
  assert.equal(marker.hidden, false);
  assert.equal(marker.style.backgroundColor, "#4c78a8");
  mock.win.dispatch("blur", {}, false);
  assert.equal(marker.hidden, true);
  assert.equal(calls.at(-1).value, null);

  // Cleanup removes marker, restores container inline position, and detaches listeners
  detach();
  assert.equal(marker.removed, true);
  assert.equal(mock.container.style.position, "");
  assert.equal(mock.canvas.listenerCount("pointermove"), 0);
  assert.equal(mock.win.listenerCount("scroll", true), 0);
  assert.equal(mock.win.listenerCount("blur", false), 0);
});

test("attachPathHover preserves CSS positioning when container is already positioned and ignores zero-sized canvas", (t) => {
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  t.after(() => {
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  });

  const mock = createMockChartDom({
    computedPosition: "relative",
    rect: { left: 0, top: 0, width: 0, height: 0 },
  });
  globalThis.document = mock.doc;
  globalThis.getComputedStyle = () => ({ position: "relative" });

  const calls = [];
  const detach = attachPathHover(mock.view, mock.container, 8, (event, value) => {
    calls.push({ event, value });
  });

  assert.equal(mock.container.style.position, "");
  mock.canvas.dispatch("pointermove", { clientX: 100, clientY: 100 });
  assert.equal(mock.container.children[0].hidden, true);
  assert.equal(calls.length, 0);
  detach();
});

test("A2UI Chart renders positioned viewport/vega containers and styles chart hover + tooltip for standalone windows", async (t) => {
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
        name: "a2ui-chart-ssr-stubs",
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

  const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-chart-ssr-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const bundlePath = path.join(tempDir, "renderer.mjs");
  writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
  const { KeylineA2UIRenderer } = await import(pathToFileURL(bundlePath).href);

  const surface = {
    surfaceId: "chart-surface",
    rootId: "chart-1",
    components: {
      "chart-1": {
        id: "chart-1",
        type: "Chart",
        kind: "vega-lite",
        title: "每日整体 DAU",
        height: 260,
        spec: {
          mark: "line",
          data: { values: [{ date: "2026-12-14", dau: 700 }] },
          encoding: {
            x: { field: "date", type: "ordinal" },
            y: { field: "dau", type: "quantitative" },
          },
        },
      },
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

  assert.match(html, /class="a2ui-chart-card"/);
  assert.match(html, /class="a2ui-chart-viewport"[^>]*data-kind="vega-lite"/);
  assert.match(html, /class="a2ui-chart-vega"[^>]*style="min-height:260px"/);

  const css = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");
  assert.match(css, /\.a2ui-chart-viewport\s*\{[^}]*position:\s*relative/s);
  assert.match(css, /\.a2ui-chart-vega,\s*\.a2ui-chart-vega\s*>\s*div\s*\{[^}]*position:\s*relative/s);
  assert.match(css, /\.a2ui-chart-viewport:not\(\[data-hovering\]\)\s+\.agent-chart-hover-point\s*\{[^}]*visibility:\s*hidden/s);

  const rendererSrc = readFileSync(path.join(REPO_ROOT, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  assert.match(rendererSrc, /import\s+["']\.\.\/panels\/agent-visual\.css["']/);
  assert.match(rendererSrc, /import\s+["']\.\.\/\.\.\/packages\/ui\/tooltip\.css["']/);
  assert.match(rendererSrc, /<AgentChartTooltip\s+hover=\{hover\}\s*\/>/);
});
