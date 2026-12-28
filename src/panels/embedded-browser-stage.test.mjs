import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./EmbeddedBrowserView.tsx";',
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom"],
  loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".woff2": "empty" },
  logLevel: "silent",
  define: { "import.meta.env.DEV": "false" },
});

const mod = { exports: {} };
const require = createRequire(import.meta.url);
new Function("require", "module", "exports", outputFiles[0].text)(require, mod, mod.exports);
const { EmbeddedBrowserView, resolveBrowserStageLayout } = mod.exports;

function renderBrowser(props = {}) {
  return renderToStaticMarkup(React.createElement(EmbeddedBrowserView, {
    snapshot: null,
    scope: { kind: "agent" },
    ...props,
  }));
}

test("standalone Browser mounts directly in wide inline mode without first-frame overlay/split flash", () => {
  const html = renderBrowser({ standalone: true, fullscreen: false });
  assert.match(html, /class="eb-shell"[^>]*data-mode="main"/);
  assert.match(html, /class="eb-start-page"[^>]*data-mode="main"/);
  const drawerMatch = html.match(/<div[^>]*class="eb-drawer-wrap"[^>]*>/);
  assert.ok(drawerMatch, "expected .eb-drawer-wrap element");
  assert.match(drawerMatch[0], /data-open="false"/);
  assert.doesNotMatch(
    drawerMatch[0],
    /data-overlay="true"/,
    "standalone Browser must not mount with data-overlay=true before stage measurement",
  );
});

test("sidebar Browser mounts in split overlay mode when collapsed, and main inline mode when fullscreen", () => {
  const splitHtml = renderBrowser({ standalone: false, fullscreen: false });
  assert.match(splitHtml, /class="eb-shell"[^>]*data-mode="split"/);
  assert.match(splitHtml, /class="eb-start-page"[^>]*data-mode="split"/);
  const splitDrawer = splitHtml.match(/<div[^>]*class="eb-drawer-wrap"[^>]*>/);
  assert.ok(splitDrawer);
  assert.match(splitDrawer[0], /data-overlay="true"/);

  const fullHtml = renderBrowser({ standalone: false, fullscreen: true });
  assert.match(fullHtml, /class="eb-shell"[^>]*data-mode="main"/);
  const fullDrawer = fullHtml.match(/<div[^>]*class="eb-drawer-wrap"[^>]*>/);
  assert.ok(fullDrawer);
  assert.doesNotMatch(fullDrawer[0], /data-overlay="true"/);
});

test("resolveBrowserStageLayout handles unmeasured, narrow, wide, and fullscreen stages", () => {
  assert.equal(typeof resolveBrowserStageLayout, "function");
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: null, fullscreen: false, standalone: true }),
    { isWideStage: true, drawerUsesOverlay: false },
  );
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: 0, fullscreen: false, standalone: true }),
    { isWideStage: true, drawerUsesOverlay: false },
  );
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: 480, fullscreen: false, standalone: true }),
    { isWideStage: false, drawerUsesOverlay: true },
  );
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: 600, fullscreen: false, standalone: false }),
    { isWideStage: true, drawerUsesOverlay: false },
  );
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: 480, fullscreen: true, standalone: false }),
    { isWideStage: true, drawerUsesOverlay: false },
  );
  assert.deepEqual(
    resolveBrowserStageLayout({ stageWidth: null, fullscreen: false, standalone: false }),
    { isWideStage: false, drawerUsesOverlay: true },
  );
});

test("EmbeddedBrowserView measures stage width before paint and isolates drawer mode switches", () => {
  const tsx = readFileSync(new URL("./EmbeddedBrowserView.tsx", import.meta.url), "utf8");
  assert.match(
    tsx,
    /useLayoutEffect\(\(\)\s*=>\s*\{\s*const el = stageRef\.current;/,
    "stageRef width must be measured in useLayoutEffect before first paint",
  );
  assert.match(
    tsx,
    /key=\{drawerUsesOverlay\s*\?\s*"overlay"\s*:\s*"inline"\}/,
    "eb-drawer-wrap must remount cleanly across overlay/inline switches to avoid width transition",
  );
});

test("closed overlay drawer CSS keeps width 0 so switching to inline cannot slide viewport from left", () => {
  const css = readFileSync(new URL("./embedded-browser.css", import.meta.url), "utf8");
  const closedOverlay = css.match(/\.eb-drawer-wrap\[data-overlay="true"\]\s*\{([^}]*)\}/);
  assert.ok(closedOverlay, "expected .eb-drawer-wrap[data-overlay=\"true\"] rule");
  assert.match(closedOverlay[1], /\bwidth:\s*0\s*;/);
  assert.doesNotMatch(closedOverlay[1], /\bwidth:\s*100%\s*;/);
  assert.match(closedOverlay[1], /width\s+0s\s+linear\s+180ms/);

  const openOverlay = css.match(/\.eb-drawer-wrap\[data-overlay="true"\]\[data-open="true"\]\s*\{([^}]*)\}/);
  assert.ok(openOverlay, "expected .eb-drawer-wrap[data-overlay=\"true\"][data-open=\"true\"] rule");
  assert.match(openOverlay[1], /\bwidth:\s*100%\s*;/);
  assert.match(openOverlay[1], /width\s+0s\s+linear\s+0s/);

  // Explicit inline drawer toggle animation stays intact.
  const baseDrawer = css.match(/\.eb-drawer-wrap\s*\{([^}]*)\}/);
  assert.ok(baseDrawer);
  assert.match(baseDrawer[1], /width\s+240ms/);
});

test("EmbeddedBrowserView uses geometry-aware overlay checks and frozen poster backdrop on occlusion", () => {
  const tsx = readFileSync(new URL("./EmbeddedBrowserView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./embedded-browser.css", import.meta.url), "utf8");
  assert.match(tsx, /hasOverlappingBrowserOverlay\(viewportRef\.current\)/);
  assert.match(tsx, /"browser_capture_poster"/);
  assert.match(tsx, /className="eb-occluded-poster"/);
  assert.match(css, /\.eb-occluded-poster\s*\{[^}]*pointer-events:\s*none;/);
});

test("EmbeddedBrowserView tracks ancestor transitions and animations for native viewport geometry", () => {
  const tsx = readFileSync(new URL("./EmbeddedBrowserView.tsx", import.meta.url), "utf8");
  assert.match(tsx, /import\s*\{\s*observeBrowserViewportGeometry\s*\}\s*from\s*"\.\.\/shared\/browser-viewport-geometry"/);
  assert.match(tsx, /observeBrowserViewportGeometry\(viewportRef\.current,\s*\(\)\s*=>\s*pushBounds\(false\)\)/);
});
