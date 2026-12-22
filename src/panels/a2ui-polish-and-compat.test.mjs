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
            name: "a2ui-polish-ssr-stubs",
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

      const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-polish-ssr-"));
      const bundlePath = path.join(tempDir, "bundle.mjs");
      writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
      const mod = await import(pathToFileURL(bundlePath).href);
      return {
        KeylineA2UIRenderer: mod.KeylineA2UIRenderer,
        InlineA2UICard: mod.InlineA2UICard,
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

test("KeylineA2UIRenderer renders official A2UI declarative loop templates and nested relative bindings", async () => {
  const { KeylineA2UIRenderer } = await loadModules();
  const surface = {
    surfaceId: "tpl-surface",
    rootId: "root",
    components: {
      root: {
        id: "root",
        type: "Grid",
        columns: 2,
        children: { template: { componentId: "card_tpl", path: "/projects" } },
      },
      card_tpl: {
        id: "card_tpl",
        type: "Card",
        title: { path: "title" },
        badge: { path: "status" },
        badgeTone: { path: "tone" },
        children: { explicitList: ["meta_text", "tag_row"] },
      },
      meta_text: {
        id: "meta_text",
        type: "Text",
        text: { path: "/orgName" },
      },
      tag_row: {
        id: "tag_row",
        type: "Row",
        children: { template: { componentId: "tag_badge", dataBinding: "tags" } },
      },
      tag_badge: {
        id: "tag_badge",
        type: "Badge",
        label: { path: "." },
      },
    },
    dataModel: {
      orgName: "Keyline Lab",
      projects: [
        { title: "桌面工作台", status: "运行中", tone: "ok", tags: ["A2UI", "Rust"] },
        { title: "移动伴侣", status: "待发布", tone: "warn", tags: ["Web"] },
      ],
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );

  assert.match(html, /桌面工作台/);
  assert.match(html, /移动伴侣/);
  assert.match(html, /运行中/);
  assert.match(html, /待发布/);
  assert.match(html, /Keyline Lab/);
  assert.match(html, /A2UI/);
  assert.match(html, /Rust/);
  assert.match(html, /Web/);
});

test("Component polish: Select searchable/multiple, Button menu/icon, Table action overflow, Drawer center modal, KeyValue metric/trend, and universal tooltip", async () => {
  const { KeylineA2UIRenderer, InlineA2UICard } = await loadModules();
  const a2uiCss = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");
  assert.match(a2uiCss, /\.a2ui-drawer-panel\[data-side="center"\]/);
  assert.match(a2uiCss, /\.a2ui-kv\[data-emphasis="metric"\]/);
  assert.match(a2uiCss, /\.a2ui-select-trigger/);
  assert.match(a2uiCss, /\.a2ui-stream-badge/);

  const surface = {
    surfaceId: "polish-surface",
    rootId: "root",
    components: {
      root: {
        id: "root",
        type: "Column",
        children: ["kpi", "sel_multi", "sel_search", "btn_menu", "tbl", "tip_badge", "center_modal"],
      },
      kpi: {
        id: "kpi",
        type: "KeyValue",
        layout: "grid",
        emphasis: "metric",
        items: [
          { label: "月活用户", value: "12,480", trend: "+18.4%", icon: "user" },
          { label: "错误率", value: "0.42%", trend: "-0.12%", icon: "alert" },
        ],
      },
      sel_multi: {
        id: "sel_multi",
        type: "Select",
        label: "标签筛选",
        showLabel: true,
        multiple: true,
        searchable: true,
        values: { path: "/tags" },
        options: [
          { value: "fe", label: "前端" },
          { value: "be", label: "后端" },
          { value: "ai", label: "AI" },
        ],
      },
      sel_search: {
        id: "sel_search",
        type: "Select",
        label: "负责人",
        searchable: true,
        clearable: true,
        value: { path: "/owner" },
        options: [
          { value: "alice", label: "Alice" },
          { value: "bob", label: "Bob" },
        ],
      },
      btn_menu: {
        id: "btn_menu",
        type: "Button",
        label: "批量操作",
        icon: "settings",
        tooltip: "展开批量操作菜单",
        menu: [
          { label: "导出 CSV", icon: "download", shortcut: "⌘E", action: { name: "export_csv" } },
          { label: "批量删除", icon: "trash", tone: "danger", action: { name: "batch_delete" } },
        ],
      },
      tbl: {
        id: "tbl",
        type: "Table",
        columns: [
          { key: "name", label: "名称" },
          { key: "ops", label: "操作" },
        ],
        rows: [
          {
            id: "r1",
            name: "发布脚本",
            ops: {
              actions: [
                { label: "查看", action: { name: "view" } },
                { label: "编辑", action: { name: "edit" } },
                { label: "复制", action: { name: "dup" } },
                { label: "删除", tone: "danger", action: { name: "del" } },
              ],
            },
          },
        ],
      },
      tip_badge: {
        id: "tip_badge",
        type: "Badge",
        label: "SLA 99.9%",
        tone: "ok",
        tooltip: "过去 30 天在线率统计",
      },
      center_modal: {
        id: "center_modal",
        type: "Drawer",
        open: true,
        side: "center",
        width: 480,
        title: "快速新建条目",
        subtitle: "居中轻弹窗模式",
        children: ["modal_txt"],
      },
      modal_txt: { id: "modal_txt", type: "Text", text: "弹窗正文内容" },
    },
    dataModel: {
      tags: ["fe", "ai"],
      owner: "alice",
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );

  // Metric KeyValue + auto-inferred trend tones (`+` -> ok, `-` -> danger) + icons
  assert.match(html, /data-emphasis="metric"/);
  assert.match(html, /class="a2ui-kv-trend"[^>]*data-tone="ok"[^>]*>\+18\.4%</);
  assert.match(html, /class="a2ui-kv-trend"[^>]*data-tone="danger"[^>]*>-0\.12%</);
  assert.match(html, /class="a2ui-kv-icon"/);

  // Multi-select & searchable select triggers with chips
  assert.match(html, /data-multiple="true"/);
  assert.match(html, /class="a2ui-select-chip"[^>]*>前端</);
  assert.match(html, /class="a2ui-select-chip"[^>]*>AI</);
  assert.match(html, /data-searchable="true"/);
  assert.match(html, /Alice/);

  // Button menu trigger + aria-haspopup="menu" + tooltip
  assert.match(html, /aria-haspopup="menu"/);
  assert.match(html, /批量操作/);
  assert.match(html, /展开批量操作菜单/);

  // Table auto-overflow: first 2 inline (`查看`, `编辑`), remaining collapsed into `···` menu button
  assert.match(html, />查看</);
  assert.match(html, />编辑</);
  assert.match(html, /class="[^"]*a2ui-table-more-btn[^"]*"[^>]*><span>···</);

  // Universal tooltip rendered on Badge
  assert.match(html, /role="tooltip"[^>]*>过去 30 天在线率统计</);

  // Centered modal Drawer
  assert.match(html, /class="a2ui-drawer-backdrop"[^>]*data-side="center"/);
  assert.match(html, /class="a2ui-drawer-panel"[^>]*data-side="center"/);
  assert.match(html, /--a2ui-drawer-width:480px/);
  assert.match(html, /快速新建条目/);

  // InlineA2UICard streaming mode renders streaming attribute & status indicator
  const streamHtml = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface: {
        surfaceId: "s-stream",
        rootId: "t1",
        components: { t1: { id: "t1", type: "Text", text: "流式内容" } },
        dataModel: {},
      },
      streaming: true,
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );
  assert.match(streamHtml, /data-streaming="true"/);
  assert.match(streamHtml, /class="a2ui-stream-badge"/);
  assert.match(streamHtml, /流式内容/);
});
