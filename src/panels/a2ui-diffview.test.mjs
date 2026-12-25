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

let bundlePromise;

async function loadModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const externalUrlMap = new Map([
        ["react", pathToFileURL(requireFromRepo.resolve("react")).href],
        ["react/jsx-runtime", pathToFileURL(requireFromRepo.resolve("react/jsx-runtime")).href],
        ["react-dom", pathToFileURL(requireFromRepo.resolve("react-dom")).href],
        ["react-markdown", pathToFileURL(path.join(REPO_ROOT, "node_modules/react-markdown/index.js")).href],
        ["remark-gfm", pathToFileURL(path.join(REPO_ROOT, "node_modules/remark-gfm/index.js")).href],
      ]);

      const entryCode = `
        export { KeylineA2UIRenderer } from ${JSON.stringify(path.join(REPO_ROOT, "src/a2ui/KeylineA2UIRenderer.tsx"))};
        export { InlineA2UICard } from ${JSON.stringify(path.join(REPO_ROOT, "src/a2ui/InlineA2UICard.tsx"))};
        export { parseInlineA2UIBlock } from ${JSON.stringify(path.join(REPO_ROOT, "packages/agent/a2ui.ts"))};
      `;

      const result = await build({
        stdin: {
          contents: entryCode,
          resolveDir: REPO_ROOT,
          loader: "tsx",
        },
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        jsx: "automatic",
        plugins: [
          {
            name: "a2ui-diffview-ssr-stubs",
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

      const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-diffview-ssr-"));
      const bundlePath = path.join(tempDir, "bundle.mjs");
      writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
      const mod = await import(pathToFileURL(bundlePath).href);
      return {
        KeylineA2UIRenderer: mod.KeylineA2UIRenderer,
        InlineA2UICard: mod.InlineA2UICard,
        parseInlineA2UIBlock: mod.parseInlineA2UIBlock,
        tempDir,
      };
    })();
  }
  return bundlePromise;
}

test.after(async () => {
  if (!bundlePromise) return;
  const loaded = await bundlePromise.catch(() => null);
  if (loaded?.tempDir) rmSync(loaded.tempDir, { recursive: true, force: true });
});

const SAMPLE_BEFORE = "timeoutMs: 30000\nretry: 1\nregion: cn-beijing";
const SAMPLE_AFTER = "timeoutMs: 60000\nretry: 3\nregion: cn-beijing\nfallback: true";

test("Inline DiffView renders built-in header bar & mode switcher by default, respects defaultMode, and locks on fixed mode or allowModeSwitch=false", async () => {
  const { InlineA2UICard } = await loadModules();

  // 1. Bare inline DiffView -> header bar + switcher active, starts in side-by-side on desktop SSR
  const bareHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-bare",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", beforeLabel: "旧配置", afterLabel: "新配置", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(bareHtml, /class="a2ui-diff"[^>]*data-mode="side-by-side"[^>]*data-has-header="true"[^>]*data-switchable="true"/);
  assert.match(bareHtml, /class="a2ui-diff-head"/);
  assert.match(bareHtml, /旧配置 → 新配置/);
  assert.match(bareHtml, /class="a2ui-diff-stat" data-kind="add">\+3</);
  assert.match(bareHtml, /class="a2ui-diff-stat" data-kind="del">-2</);
  assert.match(bareHtml, /class="a2ui-diff-mode-switch"/);
  assert.match(bareHtml, /data-mode="side-by-side" aria-pressed="true"/);
  assert.match(bareHtml, /data-mode="unified" aria-pressed="false"/);
  assert.match(bareHtml, /class="a2ui-diff-side-table"/);

  // 2. Inline defaultMode="unified" -> unified view WITH built-in switcher
  const defaultUniHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-def-uni",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", defaultMode: "unified", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(defaultUniHtml, /class="a2ui-diff"[^>]*data-mode="unified"[^>]*data-has-header="true"[^>]*data-switchable="true"/);
  assert.match(defaultUniHtml, /class="a2ui-diff-head-tag">DIFF</);
  assert.match(defaultUniHtml, /data-mode="unified" aria-pressed="true"/);
  assert.match(defaultUniHtml, /class="a2ui-diff-uni-line"/);
  assert.doesNotMatch(defaultUniHtml, /class="a2ui-diff-side-table"/);

  // 3. Inline explicit fixed mode="unified" -> fixed unified WITHOUT header bar or switcher
  const fixedUniHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-fixed-uni",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", mode: "unified", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(fixedUniHtml, /class="a2ui-diff"[^>]*data-mode="unified"/);
  assert.doesNotMatch(fixedUniHtml, /class="a2ui-diff-head"/);
  assert.doesNotMatch(fixedUniHtml, /class="a2ui-diff-mode-switch"/);
  assert.match(fixedUniHtml, /class="a2ui-diff-uni-line"/);

  // 4. Inline explicit fixed mode="side-by-side" -> fixed side-by-side WITHOUT header bar
  const fixedSplitHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-fixed-split",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", mode: "side-by-side", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.doesNotMatch(fixedSplitHtml, /class="a2ui-diff-head"/);
  assert.match(fixedSplitHtml, /class="a2ui-diff-side-table"/);

  // 5. Inline locked via allowModeSwitch=false -> no switcher
  const lockedHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-locked",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", allowModeSwitch: false, before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.doesNotMatch(lockedHtml, /class="a2ui-diff-head"/);
  assert.doesNotMatch(lockedHtml, /class="a2ui-diff-mode-switch"/);

  // 6. Inline showHeaderBar=true with allowModeSwitch=false -> header with stats, no switcher
  const statsOnlyHeadHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-head-only",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", mode: "unified", showHeaderBar: true, beforeLabel: "A", afterLabel: "B", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(statsOnlyHeadHtml, /class="a2ui-diff-head"/);
  assert.match(statsOnlyHeadHtml, /A → B/);
  assert.doesNotMatch(statsOnlyHeadHtml, /class="a2ui-diff-mode-switch"/);

  // 7. Inline explicit mode="unified" + allowModeSwitch=true -> unlocked switchable unified
  const unlockedUniHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-unlocked-uni",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", mode: "unified", allowModeSwitch: true, before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(unlockedUniHtml, /class="a2ui-diff-head"/);
  assert.match(unlockedUniHtml, /class="a2ui-diff-mode-switch"/);
  assert.match(unlockedUniHtml, /data-mode="unified" aria-pressed="true"/);
});

test("DataModel-bound DiffView and standalone panel DiffView avoid duplicate toolbars while supporting showHeaderBar opt-in", async () => {
  const { KeylineA2UIRenderer, InlineA2UICard, parseInlineA2UIBlock } = await loadModules();

  // 1. Inline composite Card + Tabs + path-bound DiffView -> external Tabs only, no duplicate built-in switcher
  const compositeHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-composite",
        rootId: "root",
        components: {
          root: { id: "root", type: "Card", title: "配置差异", children: ["tabs", "diff"] },
          tabs: {
            id: "tabs",
            type: "Tabs",
            value: { path: "/mode" },
            options: [
              { value: "side-by-side", label: "并排" },
              { value: "unified", label: "单屏" },
            ],
          },
          diff: { id: "diff", type: "DiffView", mode: { path: "/mode" }, before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: { mode: "unified" },
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(compositeHtml, /class="a2ui-tabs-wrap"/);
  assert.match(compositeHtml, /class="a2ui-diff-uni-line"/);
  assert.doesNotMatch(compositeHtml, /class="a2ui-diff-head"/);
  assert.doesNotMatch(compositeHtml, /class="a2ui-diff-mode-switch"/);

  // 1b. Inline composite Card + Tabs + path-bound DiffView even with allowModeSwitch=true + showHeaderBar=true -> stats header only, no duplicate built-in switcher
  const compositeBoundSwitchHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-composite-bound-flag",
        rootId: "root",
        components: {
          root: { id: "root", type: "Card", title: "配置差异", children: ["tabs", "diff"] },
          tabs: {
            id: "tabs",
            type: "Tabs",
            value: { path: "/mode" },
            options: [
              { value: "side-by-side", label: "并排" },
              { value: "unified", label: "单屏" },
            ],
          },
          diff: { id: "diff", type: "DiffView", mode: { path: "/mode" }, showHeaderBar: true, allowModeSwitch: true, before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: { mode: "unified" },
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(compositeBoundSwitchHtml, /class="a2ui-tabs-wrap"/);
  assert.match(compositeBoundSwitchHtml, /class="a2ui-diff-head"/);
  assert.doesNotMatch(compositeBoundSwitchHtml, /class="a2ui-diff-mode-switch"/);

  // 1c. Official v0.8 `{ path, literalString }` fallback bindings render live & fallback values without spawning duplicate switchers
  const v08Surface = parseInlineA2UIBlock(JSON.stringify({
    type: "DiffView",
    before: { path: "/liveBefore", literalString: "old-fallback" },
    after: { path: "/missingAfter", literalString: "new-fallback" },
    mode: { path: "/missingMode", literalString: "unified" },
    dataModel: { liveBefore: "old-live" },
  }));
  assert.ok(v08Surface);
  const v08Html = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: v08Surface,
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(v08Html, /-old-live/);
  assert.match(v08Html, /\+new-fallback/);
  assert.match(v08Html, /class="a2ui-diff-uni-line"/);
  assert.doesNotMatch(v08Html, /class="a2ui-diff-mode-switch"/);

  // 2. Panel mode (inline=false) mirroring text-diff tool: bare, fixed, and bound all suppress duplicate bar
  const panelDefaultHtml = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface: {
        surfaceId: "diff-panel-default",
        rootId: "root",
        components: {
          root: { id: "root", type: "Column", children: ["d_bare", "d_bound"] },
          d_bare: { id: "d_bare", type: "DiffView", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
          d_bound: { id: "d_bound", type: "DiffView", mode: { path: "/diffRenderMode" }, before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: { diffRenderMode: "unified" },
      },
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );
  assert.doesNotMatch(panelDefaultHtml, /class="a2ui-diff-head"/);
  assert.doesNotMatch(panelDefaultHtml, /class="a2ui-diff-mode-switch"/);

  // 3. Panel mode opt-in via showHeaderBar=true -> renders header bar & mode switcher
  const panelOptInHtml = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface: {
        surfaceId: "diff-panel-optin",
        rootId: "d",
        components: {
          d: { id: "d", type: "DiffView", showHeaderBar: true, beforeLabel: "v1", afterLabel: "v2", before: SAMPLE_BEFORE, after: SAMPLE_AFTER },
        },
        dataModel: {},
      },
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );
  assert.match(panelOptInHtml, /class="a2ui-diff-head"/);
  assert.match(panelOptInHtml, /v1 → v2/);
  assert.match(panelOptInHtml, /class="a2ui-diff-mode-switch"/);

  // 4. Empty & identical DiffView omit header bar
  const emptyHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "diff-empty",
        rootId: "root",
        components: {
          root: { id: "root", type: "Column", children: ["d1", "d2"] },
          d1: { id: "d1", type: "DiffView", before: "", after: "" },
          d2: { id: "d2", type: "DiffView", before: "same\nline", after: "same\nline" },
        },
        dataModel: {},
      },
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.doesNotMatch(emptyHtml, /class="a2ui-diff-head"/);
  assert.match(emptyHtml, /两段文本完全一致/);
});

test("a2ui.css defines light, dark, inline, and narrow-safe styles for DiffView header bar and mode switch", () => {
  const css = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");
  assert.match(css, /\.a2ui-diff-head\s*\{/);
  assert.match(css, /\.a2ui-diff-mode-switch\s*\{/);
  assert.match(css, /\.a2ui-diff-mode-btn\[aria-pressed="true"\]\s*\{/);
  assert.match(css, /\.a2ui-diff-stat\[data-kind="add"\]\s*\{/);
  assert.match(css, /\.a2ui-diff-stat\[data-kind="del"\]\s*\{/);
  assert.match(css, /\.a2ui-diff-side-table\s*\{[^}]*min-width:\s*460px;/);
  assert.match(css, /:root\[data-keyline-appearance="dark"\]\s+\.a2ui-root\.a2ui-inline-host\s+\.a2ui-diff-head\s*\{/);
  assert.match(css, /:root\[data-keyline-appearance="dark"\]\s+\.a2ui-diff\s*\{[^}]*--a2ui-diff-btn-active-bg:/);
  assert.match(css, /:root\[data-keyline-appearance="dark"\]\s+\.a2ui-diff\s*\{[^}]*--a2ui-diff-btn-focus-bg:/);
  assert.match(css, /\.a2ui-diff-mode-btn:focus-visible,\s*\.a2ui-diff-mode-btn\[aria-pressed="true"\]:focus-visible\s*\{[^}]*background-color:\s*var\(--a2ui-diff-btn-focus-bg\)/);
  // Ensure dark-mode selectors do not override button :focus-visible with higher specificity
  assert.doesNotMatch(css, /:root[^\n]*\.a2ui-diff-mode-btn\[aria-pressed="true"\]/);
});
