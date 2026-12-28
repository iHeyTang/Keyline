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

test("InlineA2UICard exposes data-browser-link-href on web link buttons, callouts, empty states, tables, markdown, and loop items", async () => {
  const { InlineA2UICard } = await loadModules();
  const surface = {
    surfaceId: "link-buttons-surface",
    rootId: "root",
    components: {
      root: {
        id: "root",
        type: "Column",
        children: ["actions", "callout", "empty", "md", "tbl", "loop_row"],
      },
      actions: {
        id: "actions",
        type: "Row",
        children: ["btn_prefill", "btn_send", "btn_asc", "btn_browser_ref", "btn_tab_ref", "btn_task", "btn_disabled"],
      },
      btn_prefill: {
        id: "btn_prefill",
        type: "Button",
        label: "填写实测反馈",
        action: { name: "prefill_prompt", context: { prompt: "反馈：" } },
      },
      btn_send: {
        id: "btn_send",
        type: "Button",
        label: "复核改动",
        action: { name: "send_prompt", context: { prompt: "请复核" } },
      },
      btn_asc: {
        id: "btn_asc",
        type: "Button",
        label: "打开 App Store Connect",
        action: { name: "open_link", context: { href: "https://appstoreconnect.apple.com/apps" } },
      },
      btn_browser_ref: {
        id: "btn_browser_ref",
        type: "Button",
        label: "查看控制台",
        action: { name: "open_url", context: { url: "keyline://browser/open?url=https%3A%2F%2Fconsole.example.com" } },
      },
      btn_tab_ref: {
        id: "btn_tab_ref",
        type: "Button",
        label: "回到内置浏览器预览",
        action: { name: "open_url", context: { url: "keyline://browser/tab/tab_fdceee89" } },
      },
      btn_task: {
        id: "btn_task",
        type: "Button",
        label: "打开关联任务",
        action: { name: "open_link", context: { href: "keyline://task/task-42" } },
      },
      btn_disabled: {
        id: "btn_disabled",
        type: "Button",
        label: "已禁用链接",
        disabled: true,
        action: { name: "open_link", context: { href: "https://disabled.example.com" } },
      },
      callout: {
        id: "callout",
        type: "Callout",
        tone: "info",
        message: "构建已上传",
        actionLabel: "查看构建",
        action: { name: "open_link", context: { href: "https://builds.example.com/3" } },
      },
      empty: {
        id: "empty",
        type: "EmptyState",
        title: "暂无记录",
        actionLabel: "前往文档",
        action: { name: "open_url", context: { url: "https://docs.example.com/guide" } },
      },
      md: {
        id: "md",
        type: "Markdown",
        content: "详情见 [发布说明](https://notes.example.com/v3)",
      },
      tbl: {
        id: "tbl",
        type: "Table",
        columns: [
          { key: "doc", label: "文档" },
          { key: "ops", label: "操作" },
        ],
        rows: [
          {
            id: "r1",
            doc: { text: "测试报告", href: "https://qa.example.com/report" },
            ops: {
              actions: [
                { label: "打开日志", action: { name: "open_url", context: { url: "https://logs.example.com/run/1" } } },
              ],
            },
          },
        ],
      },
      loop_row: {
        id: "loop_row",
        type: "Row",
        children: { template: { componentId: "loop_btn", dataBinding: "/links" } },
      },
      loop_btn: {
        id: "loop_btn",
        type: "Button",
        label: { path: "title" },
        action: { name: "open_link", context: { href: { path: "url" } } },
      },
    },
    dataModel: {
      links: [
        { title: "动态站点", url: "https://dynamic.example.com/item-1" },
      ],
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(InlineA2UICard, {
      surface,
      superseded: true,
      onOpenLink: () => {},
      renderToolEmbed: () => null,
    }),
  );

  assert.match(html, /data-browser-link-href="https:\/\/appstoreconnect\.apple\.com\/apps"[^>]*>[\s\S]*?打开 App Store Connect<\/span><\/button>/);
  assert.match(html, /打开网页链接（右键可选择浏览器）/);
  assert.match(html, /data-browser-link-href="keyline:\/\/browser\/open\?url=https%3A%2F%2Fconsole\.example\.com"/);
  assert.match(html, /https:\/\/console\.example\.com\//);
  assert.match(html, /在内置浏览器中打开（已关闭将自动重新打开）/);
  assert.doesNotMatch(html, /a2ui-action-tooltip-preview[^>]*>[^<]*keyline:\/\/browser\/tab\/tab_fdceee89/);
  assert.doesNotMatch(html, /data-browser-link-href="keyline:\/\/task\/task-42"/);
  assert.match(html, /在 Keyline 内打开/);
  assert.doesNotMatch(html, /data-browser-link-href="https:\/\/disabled\.example\.com"/);
  assert.match(html, /data-browser-link-href="https:\/\/builds\.example\.com\/3"/);
  assert.match(html, /data-browser-link-href="https:\/\/docs\.example\.com\/guide"/);
  assert.match(html, /<a href="https:\/\/notes\.example\.com\/v3" data-browser-link-href="https:\/\/notes\.example\.com\/v3">发布说明<\/a>/);
  assert.match(html, /class="a2ui-table-link" data-browser-link-href="https:\/\/qa\.example\.com\/report"/);
  assert.match(html, /data-browser-link-href="https:\/\/logs\.example\.com\/run\/1"/);
  assert.match(html, /data-browser-link-href="https:\/\/dynamic\.example\.com\/item-1"/);
});
