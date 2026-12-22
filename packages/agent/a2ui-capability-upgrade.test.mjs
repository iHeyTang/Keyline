import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseInlineA2UIBlock } from "./a2ui.ts";
import { filterPermittedA2UIEffects, MicroToolA2UISessionManager } from "./micro-tool-runner.ts";
import { renderInlineBlocksForExternalText } from "./text-sanitize.ts";

test("parseInlineA2UIBlock compiles Grid, Drawer, CheckboxGroup, RadioGroup, Slider, and dynamic path-bound options/columns", () => {
  const surface = parseInlineA2UIBlock(JSON.stringify({
    root: {
      type: "Column",
      children: [
        {
          type: "Grid",
          columns: 2,
          children: [
            { type: "Select", value: { path: "/sel" }, options: { path: "/selOpts" }, showLabel: true, label: "状态" },
            { type: "Tabs", value: { path: "/tab" }, options: { path: "/tabOpts" } },
            { type: "CheckboxGroup", values: { path: "/checks" }, options: { path: "/checkOpts" }, label: "筛选" },
            { type: "RadioGroup", value: { path: "/mode" }, options: ["fast", "accurate"], label: "模式" },
            { type: "Slider", value: { path: "/threshold" }, min: 0, max: 100, unit: "%" },
          ],
        },
        {
          type: "Table",
          columns: { path: "/cols" },
          rows: { path: "/rows" },
          selectable: true,
          selectedIds: { path: "/picked" },
          pageSize: 20,
        },
        {
          type: "Drawer",
          open: { path: "/drawerOpen" },
          title: "详情",
          children: [{ type: "Text", text: "抽屉内容" }],
          footer: [{ type: "Button", label: "确认", action: { name: "confirm_save" } }],
        },
      ],
    },
    dataModel: {
      sel: "open",
      selOpts: [{ value: "open", label: "待办" }],
      tab: "a",
      tabOpts: [{ value: "a", label: "全部" }],
      checks: ["x"],
      checkOpts: [{ value: "x", label: "选项 X" }],
      mode: "fast",
      threshold: 75,
      cols: [{ key: "name", label: "名称" }],
      rows: [{ id: "1", name: "条目一" }],
      picked: ["1"],
      drawerOpen: true,
    },
  }));

  assert.ok(surface);
  const comps = Object.values(surface.components);
  const grid = comps.find((c) => c.type === "Grid");
  const select = comps.find((c) => c.type === "Select");
  const tabs = comps.find((c) => c.type === "Tabs");
  const cb = comps.find((c) => c.type === "CheckboxGroup");
  const rg = comps.find((c) => c.type === "RadioGroup");
  const slider = comps.find((c) => c.type === "Slider");
  const table = comps.find((c) => c.type === "Table");
  const drawer = comps.find((c) => c.type === "Drawer");

  assert.ok(grid);
  assert.deepEqual(select?.options, { path: "/selOpts" });
  assert.deepEqual(tabs?.options, { path: "/tabOpts" });
  assert.deepEqual(cb?.options, { path: "/checkOpts" });
  assert.equal(Array.isArray(rg?.options) && rg.options.length, 2);
  assert.ok(slider);
  assert.deepEqual(table?.columns, { path: "/cols" });
  assert.ok(drawer);
  assert.equal(drawer.children.length, 1);
  assert.equal(drawer.footerIds?.length, 1);
});

test("renderInlineBlocksForExternalText summarizes Grid, open Drawer, and dynamic Table columns cleanly", () => {
  const md = renderInlineBlocksForExternalText([
    "```a2ui",
    JSON.stringify({
      root: {
        type: "Grid",
        columns: 2,
        children: [
          { type: "Text", text: "概览标题" },
          { type: "Table", columns: { path: "/cols" }, rows: { path: "/rows" } },
          { type: "Drawer", open: true, title: "展开抽屉", children: [{ type: "Text", text: "可见内容" }] },
          { type: "Drawer", open: false, title: "隐藏抽屉", children: [{ type: "Text", text: "不可见内容" }] },
        ],
      },
      dataModel: {
        cols: [{ key: "k", label: "指标" }, { key: "v", label: "数值" }],
        rows: [{ k: "营收", v: "100万" }],
      },
    }),
    "```",
  ].join("\n"));

  assert.match(md, /概览标题/);
  assert.match(md, /\| 指标 \| 数值 \|/);
  assert.match(md, /\| 营收 \| 100万 \|/);
  assert.match(md, /展开抽屉/);
  assert.match(md, /可见内容/);
  assert.doesNotMatch(md, /隐藏抽屉/);
  assert.doesNotMatch(md, /不可见内容/);
});

test("confirm effect passes filterPermittedA2UIEffects and runs end-to-end inside A2UI sandbox", async (t) => {
  const filtered = filterPermittedA2UIEffects(
    [
      {
        type: "confirm",
        title: "确认解除连接",
        message: "解除后将停止同步。",
        tone: "danger",
        afterAction: "do_disconnect",
        context: { sourceId: "s1" },
      },
      { type: "host_clipboard_read", mode: "text", afterAction: "on_clip" },
    ],
    new Set(),
  );
  assert.equal(filtered?.length, 2);
  assert.equal(filtered?.[0]?.type, "confirm");
  assert.equal(filtered?.[1]?.type, "toast");

  const dir = mkdtempSync(join(tmpdir(), "keyline-a2ui-confirm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkgDir = join(dir, "pkg");
  const dataDir = join(dir, "data");
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "confirm-demo",
    title: "确认演示",
    description: "测试 confirm effect 与新组件",
    version: "1.0.0",
    entry: "command.mjs",
    ui: "a2ui",
    permissions: [],
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
  }), "utf8");
  writeFileSync(join(pkgDir, "command.mjs"), `
export function init() {
  return {
    rootId: "root",
    dataModel: { threshold: 60, open: false },
    components: [
      { id: "root", type: "Grid", columns: 2, children: ["sl", "btn", "drawer"] },
      { id: "sl", type: "Slider", value: { path: "/threshold" }, min: 0, max: 100, unit: "%" },
      { id: "btn", type: "Button", label: "删除", tone: "danger", action: { name: "ask_delete" } },
      { id: "drawer", type: "Drawer", open: { path: "/open" }, title: "详情", children: [] },
    ],
  };
}
export function onAction(action) {
  if (action.actionName === "ask_delete") {
    return {
      effects: [{
        type: "confirm",
        title: "确认删除",
        message: "删除后不可恢复",
        tone: "danger",
        afterAction: "confirm_delete",
        context: { id: "item-1" },
      }],
    };
  }
  if (action.actionName === "confirm_delete" && action.context?.confirmed === true) {
    return {
      effects: [{ type: "toast", tone: "ok", text: "已删除 " + action.context.id }],
    };
  }
  return { effects: [] };
}
`, "utf8");

  const manager = new MicroToolA2UISessionManager(process.execPath, dataDir);
  t.after(async () => { await manager.closeAll(); });

  const initRes = await manager.initSession({
    id: "tool:confirm-demo",
    slug: "confirm-demo",
    title: "确认演示",
    description: "",
    version: "1.0.0",
    sourceKind: "community_package",
    packageDir: pkgDir,
    scopeMode: "global",
    hasCustomView: true,
    inputSchema: {},
    outputSchema: {},
    permissions: [],
    showInLauncher: true,
    enabled: true,
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  assert.ok(initRes.sessionId);

  const askRes = await manager.dispatchAction(initRes.sessionId, {
    surfaceId: "confirm-demo",
    actionName: "ask_delete",
    sourceComponentId: "btn",
    context: {},
    dataModel: { threshold: 60, open: false },
  });
  assert.equal(askRes.effects?.[0]?.type, "confirm");
  assert.equal(askRes.effects?.[0]?.afterAction, "confirm_delete");

  const doneRes = await manager.dispatchAction(initRes.sessionId, {
    surfaceId: "confirm-demo",
    actionName: "confirm_delete",
    sourceComponentId: "__host_confirm__",
    context: { id: "item-1", confirmed: true },
    dataModel: { threshold: 60, open: false },
  });
  assert.equal(doneRes.effects?.[0]?.type, "toast");
  assert.equal(doneRes.effects?.[0]?.text, "已删除 item-1");
});
