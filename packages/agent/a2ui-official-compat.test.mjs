import assert from "node:assert/strict";
import test from "node:test";
import {
  applyA2UIMessages,
  getDataAtPath,
  normalizeA2UIResponse,
  parseInlineA2UIBlock,
  parseStreamingA2UIBlock,
  repairPartialJsonPrefix,
  resolveA2UIChildren,
  resolveA2UIValue,
  resolveActionContext,
  setDataAtPath,
  validateA2UIResponse,
} from "./a2ui.ts";
import { renderInlineBlocksForExternalText } from "./text-sanitize.ts";
import { draftVibeMicroTool } from "./vibe-tool-builder.ts";

test("Official A2UI v0.8 messages, wrapped components, dataModelUpdate contents, and JSONL streams parse cleanly", () => {
  const jsonl = [
    JSON.stringify({
      beginRendering: { surfaceId: "s1", root: "root" },
    }),
    JSON.stringify({
      surfaceUpdate: {
        surfaceId: "s1",
        components: [
          {
            id: "root",
            component: {
              Column: {
                children: { explicitList: ["heading", "list_wrap", "ok_btn"] },
              },
            },
          },
          {
            id: "heading",
            component: {
              Text: {
                usageHint: "h1",
                text: { literalString: "库存清单" },
              },
            },
          },
          {
            id: "list_wrap",
            component: {
              List: {
                direction: "vertical",
                children: {
                  template: {
                    componentId: "item_card",
                    dataBinding: "/items",
                  },
                },
              },
            },
          },
          {
            id: "item_card",
            component: {
              Card: {
                child: "item_title",
              },
            },
          },
          {
            id: "item_title",
            component: {
              Text: {
                text: { path: "name" },
              },
            },
          },
          {
            id: "ok_btn_label",
            component: {
              Text: { text: { literalString: "刷新列表" } },
            },
          },
          {
            id: "ok_btn",
            component: {
              Button: {
                child: "ok_btn_label",
                primary: true,
                action: {
                  name: "refresh",
                  context: [
                    { key: "source", value: { literalString: "inventory" } },
                    { key: "first", value: { path: "/items/0/name" } },
                  ],
                },
              },
            },
          },
        ],
      },
    }),
    JSON.stringify({
      dataModelUpdate: {
        surfaceId: "s1",
        path: "/items",
        contents: [
          { key: "0", valueMap: [{ key: "name", valueString: "MacBook Pro" }] },
          { key: "1", valueMap: [{ key: "name", valueString: "Studio Display" }] },
        ],
      },
    }),
  ].join("\n");

  const surface = parseInlineA2UIBlock(jsonl, "fallback");
  assert.ok(surface);
  assert.equal(surface.surfaceId, "s1");
  assert.equal(surface.rootId, "root");
  assert.equal(surface.components.heading?.type, "Text");
  assert.equal(surface.components.heading?.type === "Text" && surface.components.heading.variant, "title");
  assert.equal(surface.components.heading?.type === "Text" && surface.components.heading.text, "库存清单");
  assert.equal(surface.components.list_wrap?.type, "Column");
  assert.equal(surface.components.ok_btn?.type, "Button");
  assert.equal(surface.components.ok_btn?.type === "Button" && surface.components.ok_btn.label, "刷新列表");
  assert.equal(surface.components.ok_btn?.type === "Button" && surface.components.ok_btn.variant, "filled");

  // Verify resolved template children and scoped relative paths
  assert.deepEqual(surface.dataModel.items, [{ name: "MacBook Pro" }, { name: "Studio Display" }]);
  const children = resolveA2UIChildren(
    surface.components.list_wrap?.type === "Column" ? surface.components.list_wrap.children : [],
    surface.dataModel,
  );
  assert.equal(children.length, 2);
  assert.equal(children[0]?.componentId, "item_card");
  assert.equal(children[0]?.scopePath, "/items/0");
  assert.equal(children[1]?.scopePath, "/items/1");

  const itemTitleComp = surface.components.item_title;
  assert.ok(itemTitleComp && itemTitleComp.type === "Text");
  assert.equal(resolveA2UIValue(itemTitleComp.text, surface.dataModel, children[0]?.scopePath), "MacBook Pro");
  assert.equal(resolveA2UIValue(itemTitleComp.text, surface.dataModel, children[1]?.scopePath), "Studio Display");

  // Verify official array-form action context resolved properly
  const btnComp = surface.components.ok_btn;
  assert.ok(btnComp && btnComp.type === "Button" && btnComp.action);
  assert.deepEqual(resolveActionContext(btnComp.action.context, surface.dataModel), {
    source: "inventory",
    first: "MacBook Pro",
  });

  // External Markdown degradation expands the template loop cleanly
  const md = renderInlineBlocksForExternalText(`\`\`\`a2ui\n${jsonl}\n\`\`\``);
  assert.match(md, /库存清单/);
  assert.match(md, /MacBook Pro/);
  assert.match(md, /Studio Display/);
  assert.match(md, /刷新列表/);
});

test("Nested templates, map collections, relative/absolute bindings, and array-preserving setDataAtPath work together", () => {
  const dm = {
    prefix: "项目",
    groups: [
      {
        title: "前端",
        tasks: [
          { id: "t1", title: "搜索下拉", done: false },
          { id: "t2", title: "循环模板", done: true },
        ],
      },
    ],
    byKey: {
      "a/b": { label: "斜杠键" },
    },
  };

  const groupInstances = resolveA2UIChildren(
    { template: { componentId: "group_card", path: "/groups" } },
    dm,
  );
  assert.equal(groupInstances.length, 1);
  assert.equal(groupInstances[0]?.scopePath, "/groups/0");

  const taskInstances = resolveA2UIChildren(
    { template: { componentId: "task_row", path: "tasks" } },
    dm,
    groupInstances[0]?.scopePath,
  );
  assert.equal(taskInstances.length, 2);
  assert.equal(taskInstances[0]?.scopePath, "/groups/0/tasks/0");
  assert.equal(taskInstances[1]?.scopePath, "/groups/0/tasks/1");

  // Relative vs absolute path resolution inside nested template
  assert.equal(resolveA2UIValue({ path: "title" }, dm, taskInstances[0]?.scopePath), "搜索下拉");
  assert.equal(resolveA2UIValue({ path: "./done" }, dm, taskInstances[1]?.scopePath), true);
  assert.equal(resolveA2UIValue({ path: "/prefix" }, dm, taskInstances[0]?.scopePath), "项目");
  assert.deepEqual(resolveActionContext({ taskId: { path: "id" }, global: { path: "/prefix" } }, dm, taskInstances[0]?.scopePath), {
    taskId: "t1",
    global: "项目",
  });

  // Map-keyed collection escapes JSON pointer `/` segment
  const mapInstances = resolveA2UIChildren(
    { template: { componentId: "kv_row", dataBinding: "/byKey" } },
    dm,
  );
  assert.equal(mapInstances.length, 1);
  assert.equal(mapInstances[0]?.scopePath, "/byKey/a~1b");
  assert.equal(getDataAtPath(dm, "label", mapInstances[0]?.scopePath), "斜杠键");

  // Two-way mutation inside nested template preserves Arrays all the way down
  const updated = setDataAtPath(dm, "/groups/0/tasks/0/done", true);
  assert.equal(Array.isArray(updated.groups), true);
  assert.equal(Array.isArray(updated.groups[0]?.tasks), true);
  assert.equal(getDataAtPath(updated, "/groups/0/tasks/0/done"), true);
  assert.equal(getDataAtPath(updated, "/groups/0/tasks/1/title"), "循环模板");
  // Original dataModel remains immutable
  assert.equal(getDataAtPath(dm, "/groups/0/tasks/0/done"), false);
});

test("parseStreamingA2UIBlock incrementally parses partial JSON prefixes and partial JSONL streams safely", () => {
  // 1. Too-early prefix returns null (stay calm pending pill)
  assert.equal(parseStreamingA2UIBlock('{"type":"Ca'), null);

  // 2. Partial JSON Card with partial trailing field parses cleanly
  const partialCard = '{"type":"Card","title":"发布进度","badge":"进行中","children":[{"type":"KeyValue","layout":"list","items":[{"label":"主站","value":"就绪"},{"label":"国际站","val';
  const repaired = repairPartialJsonPrefix(partialCard);
  assert.ok(repaired);
  assert.doesNotThrow(() => JSON.parse(repaired));

  const streamSurface = parseStreamingA2UIBlock(partialCard, "stream-1");
  assert.ok(streamSurface);
  const root = streamSurface.components[streamSurface.rootId];
  assert.equal(root?.type, "Card");
  assert.equal(root?.type === "Card" && root.title, "发布进度");

  // 3. Partial JSON with Chart omits volatile Chart mid-stream while keeping sibling Text
  const withChart = '{"type":"Column","children":[{"type":"Text","text":"汇总数据"},{"type":"Chart","kind":"vega-lite","spec":{"mark":"bar';
  const chartStream = parseStreamingA2UIBlock(withChart, "stream-2");
  assert.ok(chartStream);
  assert.equal(Object.values(chartStream.components).some((c) => c.type === "Chart"), false);
  assert.equal(Object.values(chartStream.components).some((c) => c.type === "Text" && c.text === "汇总数据"), true);

  // 4. Official A2UI JSONL stream with trailing half-written line applies complete lines
  const partialJsonl = [
    JSON.stringify({ createSurface: { surfaceId: "s", rootId: "r" } }),
    JSON.stringify({ updateComponents: { surfaceId: "s", components: [{ id: "r", type: "Text", text: "流式首段" }] } }),
    '{"updateDataModel":{"surfaceId":"s","path":"/x","val',
  ].join("\n");
  const jsonlStream = parseStreamingA2UIBlock(partialJsonl, "s");
  assert.ok(jsonlStream);
  assert.equal(jsonlStream.components.r?.type === "Text" && jsonlStream.components.r.text, "流式首段");
});

test("Catalog validates childrenSpec templates, Button.menu, Select multiple/single, and tooltip", () => {
  const validRes = normalizeA2UIResponse({
    rootId: "root",
    dataModel: { tags: ["a"], items: [{ title: "一" }] },
    components: [
      { id: "root", type: "Column", children: { explicitList: ["sel", "menu_btn", "grid_tpl"] } },
      {
        id: "sel",
        type: "Select",
        multiple: true,
        searchable: true,
        values: { path: "/tags" },
        options: [{ value: "a", label: "标签 A" }],
        tooltip: "支持关键词搜索与多选",
      },
      {
        id: "menu_btn",
        type: "Button",
        label: "更多",
        icon: "settings",
        menu: [{ label: "导出 CSV", action: { name: "export_csv" }, icon: "download" }],
      },
      {
        id: "grid_tpl",
        type: "Grid",
        columns: "auto",
        children: { template: { componentId: "tpl_card", path: "/items" } },
      },
      { id: "tpl_card", type: "Text", text: { path: "title" } },
    ],
  });
  assert.ok(validRes);
  const validReport = validateA2UIResponse(validRes, { scope: "panel" });
  assert.equal(validReport.ok, true);
  assert.equal(validReport.errors.length, 0);
  assert.equal(validReport.warnings.length, 0);

  // Defective: Button missing both action & menu, Select missing value, template dangling componentId
  const badRes = normalizeA2UIResponse({
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: { template: { componentId: "missing_tpl", path: "/items" } } },
      { id: "btn", type: "Button", label: "空按钮" },
      { id: "sel", type: "Select", options: [{ value: "x", label: "X" }] },
    ],
  });
  assert.ok(badRes);
  const badReport = validateA2UIResponse(badRes, { scope: "panel" });
  assert.equal(badReport.ok, false);
  assert.ok(badReport.errors.some((e) => e.path === "components[btn].action"));
  assert.ok(badReport.errors.some((e) => e.path === "components[sel].value"));
  assert.ok(badReport.warnings.some((w) => w.code === "dangling_ref" && w.message.includes("missing_tpl")));
});

test("draftVibeMicroTool auto-repairs A2UI schema errors in sandbox using validation diagnostics", async () => {
  let calls = 0;
  let capturedRepairPrompt = "";

  const draft = await draftVibeMicroTool({
    brief: "做一个标签筛选面板",
    titleHint: "标签筛选",
    autoRepair: true,
    maxRepairRounds: 1,
    completeText: async (systemPrompt, userPrompt) => {
      calls += 1;
      assert.match(systemPrompt, /推荐布局范式/);
      if (calls === 1) {
        // Round 1: intentionally returns a defective CheckboxGroup (`value` instead of `values`)
        return JSON.stringify({
          slug: "tag-filter-panel",
          title: "标签筛选",
          description: "按标签筛选条目",
          ui: "a2ui",
          permissions: [],
          inputSchema: { type: "object", properties: {} },
          code: `
export function init() {
  return {
    rootId: "root",
    dataModel: { picked: [] },
    components: [
      { id: "root", type: "Column", children: ["cb"] },
      { id: "cb", type: "CheckboxGroup", value: { path: "/picked" }, options: [{ value: "a", label: "A" }] },
    ],
  };
}
export function onAction() {
  return { effects: [] };
}
`,
        });
      }
      // Round 2: receives exact schema diagnostics and returns repaired code
      capturedRepairPrompt = userPrompt;
      return JSON.stringify({
        slug: "tag-filter-panel",
        title: "标签筛选",
        description: "按标签筛选条目",
        ui: "a2ui",
        permissions: [],
        inputSchema: { type: "object", properties: {} },
        code: `
export function init() {
  return {
    rootId: "root",
    dataModel: { picked: [] },
    components: [
      { id: "root", type: "Column", children: ["cb"] },
      { id: "cb", type: "CheckboxGroup", values: { path: "/picked" }, options: [{ value: "a", label: "A" }] },
    ],
  };
}
export function onAction() {
  return { effects: [] };
}
`,
      });
    },
  });

  assert.equal(calls, 2);
  assert.equal(draft.usedAi, true);
  assert.equal(draft.ui, "a2ui");
  assert.equal(draft.repairedRounds, 1);
  assert.match(capturedRepairPrompt, /components\[cb\]\.values/);
  assert.match(draft.code, /values:\s*\{\s*path:\s*"\/picked"/);

  // Confirm applyA2UIMessages handles official v0.8 messages directly too
  const direct = applyA2UIMessages(null, [
    { beginRendering: { surfaceId: "x", root: "r" } },
    { surfaceUpdate: { surfaceId: "x", components: [{ id: "r", component: { Text: { text: { literalString: "OK" } } } }] } },
  ]);
  assert.equal(direct?.components.r?.type === "Text" && direct.components.r.text, "OK");
});
