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
import { readChart } from "./agent-visual-source.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

let rendererPromise;

async function loadRenderer() {
  if (!rendererPromise) {
    rendererPromise = (async () => {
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
            name: "a2ui-upgrade-ssr-stubs",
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

      const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-a2ui-upgrade-ssr-"));
      const bundlePath = path.join(tempDir, "renderer.mjs");
      writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
      const mod = await import(pathToFileURL(bundlePath).href);
      return { KeylineA2UIRenderer: mod.KeylineA2UIRenderer, tempDir };
    })();
  }
  return rendererPromise;
}

test.after(async () => {
  if (!rendererPromise) return;
  const loaded = await rendererPromise.catch(() => null);
  if (loaded?.tempDir) rmSync(loaded.tempDir, { recursive: true, force: true });
});

test("Phase 1 fixes: Markdown keyline:// links, ImageView fit/checkerboard, SplitPane min*Px/resizable, TextField search/clearable, and glyphs", async () => {
  const { KeylineA2UIRenderer } = await loadRenderer();
  const a2uiCss = readFileSync(path.join(REPO_ROOT, "src/a2ui/a2ui.css"), "utf8");

  assert.match(a2uiCss, /\.a2ui-image-stage\[data-frame="checkerboard"\]/);
  assert.match(a2uiCss, /\.a2ui-image-img\[data-fit="cover"\]/);
  assert.match(a2uiCss, /--a2ui-split-min-left/);
  assert.match(a2uiCss, /\.a2ui-split\[data-resizable="true"\]/);

  const surface = {
    surfaceId: "phase1-fixes",
    rootId: "root",
    components: {
      root: {
        id: "root",
        type: "Column",
        children: ["md", "img", "split", "search_labeled", "text_clearable", "date_field", "list", "empty_tool"],
      },
      md: {
        id: "md",
        type: "Markdown",
        content: "查看 [任务详情](keyline://task/t-123) 与 [外部链接](https://example.com) 及 [拦截](javascript:alert(1))",
      },
      img: {
        id: "img",
        type: "ImageView",
        src: "data:image/png;base64,iVBORw0KGgo=",
        fit: "cover",
        frame: "checkerboard",
        maxHeight: 200,
      },
      split: {
        id: "split",
        type: "SplitPane",
        leftId: "left_txt",
        rightId: "right_txt",
        ratio: 0.4,
        minLeftPx: 180,
        minRightPx: 260,
        resizable: true,
      },
      left_txt: { id: "left_txt", type: "Text", text: "左栏" },
      right_txt: { id: "right_txt", type: "Text", text: "右栏" },
      search_labeled: {
        id: "search_labeled",
        type: "TextField",
        inputType: "search",
        label: "搜索关键词",
        value: { path: "/q" },
        clearable: true,
        grow: true,
        error: "请输入至少 2 个字符",
      },
      text_clearable: {
        id: "text_clearable",
        type: "TextField",
        inputType: "text",
        label: "名称",
        value: "Keyline",
        clearable: true,
      },
      date_field: {
        id: "date_field",
        type: "TextField",
        inputType: "date",
        label: "截止日期",
        value: "2026-12-31",
        disabled: true,
      },
      list: {
        id: "list",
        type: "List",
        items: [
          { id: "1", title: "文件", icon: "file" },
          { id: "2", title: "笔记", icon: "note" },
          { id: "3", title: "链接", icon: "link" },
          { id: "4", title: "灵感", icon: "spark" },
        ],
      },
      empty_tool: {
        id: "empty_tool",
        type: "EmptyState",
        icon: "tool",
        title: "暂无工具数据",
      },
    },
    dataModel: { q: "k" },
  };

  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
      onOpenLink: () => {},
    }),
  );

  // Markdown preserves keyline:// and https:// links while neutralizing javascript:
  assert.match(html, /<a[^>]+href="keyline:\/\/task\/t-123"[^>]*>任务详情<\/a>/);
  assert.match(html, /<a[^>]+href="https:\/\/example\.com"[^>]*>外部链接<\/a>/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /<span>拦截<\/span>/);

  // ImageView fit & checkerboard
  assert.match(html, /data-frame="checkerboard"/);
  assert.match(html, /data-fit="cover"/);
  assert.match(html, /object-fit:cover/);

  // SplitPane minLeftPx/minRightPx & resizable separator handle
  assert.match(html, /--a2ui-split-min-left:180px/);
  assert.match(html, /--a2ui-split-min-right:260px/);
  assert.match(html, /data-resizable="true"/);
  assert.match(html, /role="separator"/);

  // TextField search preserves label/grow/error, text clearable renders clear button, date renders type="date" + disabled
  assert.match(html, /<label class="a2ui-field-label">搜索关键词<\/label>/);
  assert.match(html, /class="a2ui-field-error"[^>]*>请输入至少 2 个字符</);
  assert.match(html, /class="a2ui-input-clearable-wrap"/);
  assert.match(html, /type="date"/);

  // Distinct icons rendered for file/note/link/spark/tool (not defaulting all to text lines)
  assert.match(html, /M4 2\.3h5\.1L12\.5 5\.7/); // file
  assert.match(html, /M6\.7 9\.3 9\.3 6\.7/); // link
  assert.match(html, /M8 2\.2 9\.4 6\.6 13\.8 8/); // spark
  assert.match(html, /M10\.4 2\.8a3\.1 3\.1/); // tool
});

test("Phase 2 enhancements & new form controls: Select showLabel/dynamic options, Tabs dynamic options, disabled/error, CodeBlock header, CheckboxGroup, RadioGroup, Slider", async () => {
  const { KeylineA2UIRenderer } = await loadRenderer();

  const surface = {
    surfaceId: "phase2-forms",
    rootId: "root",
    components: {
      root: {
        id: "root",
        type: "Column",
        children: ["tabs", "sel_legacy", "sel_labeled", "ta", "sw", "cb", "rg", "sl", "code"],
      },
      tabs: {
        id: "tabs",
        type: "Tabs",
        value: { path: "/tab" },
        options: { path: "/tabOptions" },
      },
      sel_legacy: {
        id: "sel_legacy",
        type: "Select",
        label: "旧下拉",
        value: "a",
        options: [{ value: "a", label: "选项 A" }],
      },
      sel_labeled: {
        id: "sel_labeled",
        type: "Select",
        label: "状态筛选",
        showLabel: true,
        value: { path: "/status" },
        options: { path: "/statusOptions" },
        disabled: true,
        error: "必须选择有效状态",
        grow: true,
      },
      ta: {
        id: "ta",
        type: "TextArea",
        label: "备注",
        value: "内容",
        disabled: true,
        error: "备注不能为空",
      },
      sw: {
        id: "sw",
        type: "Switch",
        label: "启用自动同步",
        checked: true,
        disabled: true,
        error: "权限不足",
      },
      cb: {
        id: "cb",
        type: "CheckboxGroup",
        label: "包含字段",
        values: { path: "/fields" },
        options: { path: "/fieldOptions" },
        direction: "horizontal",
      },
      rg: {
        id: "rg",
        type: "RadioGroup",
        label: "导出格式",
        value: { path: "/format" },
        options: [
          { value: "csv", label: "CSV" },
          { value: "xlsx", label: "Excel", count: 2 },
        ],
      },
      sl: {
        id: "sl",
        type: "Slider",
        label: "压缩质量",
        value: { path: "/quality" },
        min: 10,
        max: 100,
        step: 5,
        unit: "%",
      },
      code: {
        id: "code",
        type: "CodeBlock",
        language: "json",
        code: '{"alpha":1,"beta":2,"gamma":3,"delta":4,"epsilon":5,"zeta":6}',
        copyable: true,
        autoFormat: true,
        showHeaderBar: true,
      },
    },
    dataModel: {
      tab: "open",
      tabOptions: [
        { value: "all", label: "全部", count: 8 },
        { value: "open", label: "待处理", count: 3 },
      ],
      status: "done",
      statusOptions: [
        { value: "open", label: "进行中" },
        { value: "done", label: "已完成" },
      ],
      fields: ["price", "shipping"],
      fieldOptions: [
        { value: "price", label: "单价" },
        { value: "shipping", label: "运费" },
        { value: "tax", label: "税额" },
      ],
      format: "xlsx",
      quality: 80,
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface,
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );

  // Dynamic Tabs options
  assert.match(html, />全部<span class="a2ui-tab-count">8</);
  assert.match(html, />待处理<span class="a2ui-tab-count">3</);

  // Legacy Select does NOT emit visible <label>旧下拉</label>; showLabel Select DOES
  assert.doesNotMatch(html, /<label class="a2ui-field-label">旧下拉<\/label>/);
  assert.match(html, /<label class="a2ui-field-label">状态筛选<\/label>/);
  assert.match(
    html,
    /<button[^>]*role="option"[^>]*aria-selected="true"[^>]*>[\s\S]*?<span class="keyline-capsule-select-option-label">已完成<\/span>/,
  );
  assert.match(html, /必须选择有效状态/);
  assert.match(html, /备注不能为空/);
  assert.match(html, /权限不足/);

  // CheckboxGroup, RadioGroup, Slider
  assert.match(html, /class="a2ui-choice-group" data-dir="horizontal"/);
  assert.match(html, /class="keyline-checkbox"/);
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /class="a2ui-radio"/);
  assert.match(html, /type="range"[^>]*min="10"[^>]*max="100"[^>]*step="5"[^>]*value="80"/);
  assert.match(html, /class="a2ui-field-meta">80%</);

  // CodeBlock panel mode header bar + format toggle
  assert.match(html, /class="a2ui-codeblock-head"/);
  assert.match(html, /class="a2ui-codeblock-lang">JSON</);
});

test("Phase 3: Grid layout, Table dynamic columns / multi-select / pagination / inline cell actions, and Drawer", async () => {
  const { KeylineA2UIRenderer } = await loadRenderer();

  const makeSurface = (drawerOpen) => ({
    surfaceId: "phase3-complex",
    rootId: "root",
    components: {
      root: { id: "root", type: "Column", children: ["grid", "tbl", "drawer"] },
      grid: {
        id: "grid",
        type: "Grid",
        columns: 3,
        minItemWidth: 200,
        gap: "md",
        children: ["c1", "c2", "c3"],
      },
      c1: { id: "c1", type: "Badge", label: "指标一", tone: "ok" },
      c2: { id: "c2", type: "Badge", label: "指标二", tone: "warn" },
      c3: { id: "c3", type: "Badge", label: "指标三", tone: "accent" },
      tbl: {
        id: "tbl",
        type: "Table",
        columns: { path: "/cols" },
        rows: { path: "/rows" },
        selectable: true,
        selectedIds: { path: "/picked" },
        selectAction: { name: "on_pick" },
        pageSize: 2,
      },
      drawer: {
        id: "drawer",
        type: "Drawer",
        open: { path: "/drawerOpen" },
        title: "明细编辑",
        subtitle: "第 1 条记录",
        side: "right",
        width: 440,
        children: ["d_body"],
        footerIds: ["d_save"],
        closeAction: { name: "close_drawer" },
      },
      d_body: { id: "d_body", type: "Text", text: "抽屉正文内容" },
      d_save: { id: "d_save", type: "Button", label: "保存更改", variant: "filled", action: { name: "save" } },
    },
    dataModel: {
      drawerOpen,
      cols: [
        { key: "name", label: "商品" },
        { key: "ops", label: "操作" },
      ],
      picked: ["r1"],
      rows: [
        {
          id: "r1",
          name: "商品 A",
          ops: {
            actions: [
              { label: "编辑", action: { name: "edit_row" }, variant: "text" },
              { label: "删除", action: { name: "delete_row" }, tone: "danger" },
            ],
          },
        },
        { id: "r2", name: "商品 B", ops: { label: "查看", action: { name: "view_row" } } },
        { id: "r3", name: "商品 C", ops: { label: "查看", action: { name: "view_row" } } },
        { id: "r4", name: "商品 D", ops: { label: "查看", action: { name: "view_row" } } },
        { id: "r5", name: "商品 E", ops: { label: "查看", action: { name: "view_row" } } },
      ],
    },
  });

  const closedHtml = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface: makeSurface(false),
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );

  // Grid
  assert.match(closedHtml, /class="a2ui-grid a2ui-gap-md a2ui-pad-none"[^>]*data-cols="3"[^>]*data-has-min="true"/);
  assert.match(closedHtml, /--a2ui-grid-cols:3/);
  assert.match(closedHtml, /--a2ui-grid-min:200px/);

  // Table multi-select, pagination (only first 2 rows on page 1), inline cell actions
  assert.match(closedHtml, /data-selectable="true"/);
  assert.match(closedHtml, /data-checked="true"/);
  assert.match(closedHtml, /商品 A/);
  assert.match(closedHtml, /商品 B/);
  assert.doesNotMatch(closedHtml, /商品 C/);
  assert.match(closedHtml, /class="a2ui-table-cell-actions"/);
  assert.match(closedHtml, />编辑</);
  assert.match(closedHtml, />删除</);
  assert.match(closedHtml, /class="a2ui-table-pager"/);
  assert.match(closedHtml, /1\/3/);

  // Drawer hidden when open=false, visible when open=true
  assert.doesNotMatch(closedHtml, /抽屉正文内容/);

  const openHtml = renderToStaticMarkup(
    React.createElement(KeylineA2UIRenderer, {
      surface: makeSurface(true),
      onDataChange: () => {},
      onUserAction: () => {},
    }),
  );
  assert.match(openHtml, /class="a2ui-drawer-backdrop"/);
  assert.match(openHtml, /--a2ui-drawer-width:440px/);
  assert.match(openHtml, /明细编辑/);
  assert.match(openHtml, /抽屉正文内容/);
  assert.match(openHtml, /class="a2ui-drawer-footer"/);
  assert.match(openHtml, /保存更改/);
});

test("Phase 3 Vega-Lite layer validation accepts safe multi-layer specs and rejects unsafe fields", () => {
  const layered = readChart(JSON.stringify({
    title: "日销量与目标线",
    data: {
      values: [
        { day: "周一", sales: 120, target: 100 },
        { day: "周二", sales: 95, target: 100 },
      ],
    },
    encoding: { x: { field: "day", type: "ordinal" } },
    layer: [
      { mark: "bar", encoding: { y: { field: "sales", type: "quantitative" } } },
      { mark: { type: "rule", strokeDash: [4, 4] }, encoding: { y: { field: "target", type: "quantitative" } } },
    ],
    resolve: { scale: { y: "shared" } },
  }));
  assert.equal(Array.isArray(layered.layer), true);
  assert.equal(layered.layer.length, 2);

  // Rejects > 4 layers
  assert.throws(() => readChart(JSON.stringify({
    data: { values: [{ x: 1, y: 2 }] },
    layer: Array.from({ length: 5 }, () => ({
      mark: "line",
      encoding: { x: { field: "x", type: "quantitative" }, y: { field: "y", type: "quantitative" } },
    })),
  })));

  // Rejects nested layer or transform or data.url
  assert.throws(() => readChart(JSON.stringify({
    data: { values: [{ x: 1, y: 2 }] },
    layer: [{
      mark: "bar",
      transform: [{ calculate: "datum.x * 2", as: "z" }],
      encoding: { x: { field: "x", type: "quantitative" }, y: { field: "y", type: "quantitative" } },
    }],
  })));
  assert.throws(() => readChart(JSON.stringify({
    layer: [{
      data: { url: "https://evil.example/data.json" },
      mark: "bar",
      encoding: { x: { field: "x", type: "ordinal" }, y: { field: "y", type: "quantitative" } },
    }],
  })));

  // Rejects combining top-level mark with layer
  assert.throws(() => readChart(JSON.stringify({
    data: { values: [{ x: 1, y: 2 }] },
    mark: "bar",
    layer: [{ mark: "line", encoding: { x: { field: "x", type: "quantitative" }, y: { field: "y", type: "quantitative" } } }],
  })));
});

test("ToolPanelHost confirm effect handler and built-in skill reference stay aligned", () => {
  const hostSource = readFileSync(path.join(REPO_ROOT, "src/a2ui/ToolPanelHost.tsx"), "utf8");
  assert.match(hostSource, /eff\.type === "confirm"/);
  assert.match(hostSource, /sourceComponentId:\s*"__host_confirm__"/);
  assert.match(hostSource, /confirmed:\s*true/);
  assert.match(hostSource, /confirmed:\s*false/);

  const doc = readFileSync(
    path.join(REPO_ROOT, "packages/agent/skills/keyline-micro-tools/references/a2ui-components.md"),
    "utf8",
  );
  for (const name of ["Grid", "Drawer", "CheckboxGroup", "RadioGroup", "Slider"]) {
    assert.match(doc, new RegExp(`\`${name}\``), `skill doc should list ${name}`);
  }
  for (const eff of [
    "toast", "confirm", "copy_text", "copy_image", "save_file", "save_work",
    "open_url", "open_tool", "open_new_task", "send_to_partner",
    "prompt_secret", "pick_data_source", "configure_schedule",
    "host_clipboard_read", "host_sample_color", "host_decode_qr", "host_search_files", "host_open_path",
  ]) {
    assert.match(doc, new RegExp(`type:\\s*"${eff}"`), `skill doc should list effect ${eff}`);
  }
});
