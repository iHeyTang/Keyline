import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  applyA2UIMessages,
  getDataAtPath,
  normalizeA2UIResponse,
  resolveA2UIValue,
  setDataAtPath,
} from "./a2ui.ts";
import { BUILTIN_A2UI_TOOLS, runBuiltinToolHeadless } from "./builtin-tools.ts";
import { AgentEngine } from "./engine.ts";
import { transformJson } from "./json-tools.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { importMicroToolPackage } from "./micro-tool-runner.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { AgentStore } from "./store.ts";
import { computeTextDiff } from "./text-diff.ts";

test("A2UI surface reducer applies createSurface, updateComponents, updateDataModel, and protects prototypes", () => {
  let state = applyA2UIMessages(null, [
    { createSurface: { surfaceId: "demo", rootId: "root", title: "Demo" } },
    {
      updateComponents: {
        surfaceId: "demo",
        components: [
          { id: "root", type: "Column", children: ["txt"] },
          { id: "txt", type: "Text", text: { path: "/user/name" } },
        ],
      },
    },
    { updateDataModel: { surfaceId: "demo", path: "/user/name", value: "Keyline" } },
  ]);

  assert.ok(state);
  assert.equal(state.surfaceId, "demo");
  assert.equal(getDataAtPath(state.dataModel, "/user/name"), "Keyline");
  assert.equal(resolveA2UIValue({ path: "/user/name" }, state.dataModel), "Keyline");

  const polluted = setDataAtPath(state.dataModel, "/__proto__/hacked", true);
  assert.equal(({}).hacked, undefined);
  assert.equal(getDataAtPath(polluted, "/user/name"), "Keyline");

  const shorthand = normalizeA2UIResponse({
    rootId: "r",
    components: [{ id: "r", type: "Text", text: "hi" }],
    dataModel: { count: 3 },
  });
  assert.ok(shorthand);
  assert.equal(shorthand.messages.length, 3);

  state = applyA2UIMessages(state, [{ deleteSurface: { surfaceId: "demo" } }]);
  assert.equal(state, null);
});

test("JSON tool supports format, minify, nested expansion, error location, and tolerant repair", () => {
  const expanded = transformJson('{"payload":"{\\"ok\\":true,\\"n\\":7}"}', { operation: "expand" });
  assert.equal(expanded.ok, true);
  assert.deepEqual(expanded.parsed, { payload: { ok: true, n: 7 } });

  const broken = "{\n  // comment\n  name: 'Keyline',\n  enabled: True,\n  items: [1, 2,],\n}";
  const strictFail = transformJson(broken, { operation: "format", autoRepair: false });
  assert.equal(strictFail.ok, false);
  assert.ok(strictFail.error?.message);

  const repaired = transformJson(broken, { operation: "minify", autoRepair: true });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.repaired, true);
  assert.deepEqual(repaired.parsed, { name: "Keyline", enabled: true, items: [1, 2] });
});

test("Text diff engine computes LCS stats, unified patch, and ignoreWhitespace cleanly", () => {
  const res = computeTextDiff("alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\ndelta\n");
  assert.equal(res.stats.identical, false);
  assert.equal(res.stats.modified, 1);
  assert.equal(res.stats.added, 1);
  assert.match(res.unified, /-beta/);
  assert.match(res.unified, /\+BETA/);
  assert.match(res.unified, /\+delta/);

  const wsSame = computeTextDiff("  hello   world \n", "hello world\n", { ignoreWhitespace: true });
  assert.equal(wsSame.stats.identical, true);
});

test("Built-in 0-Token A2UI tools auto-seed into WorkspaceStore and run headless via runBuiltinToolHeadless", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-a2ui-builtins-"));
  try {
    const store = new AgentStore(dir);
    try {
      const tools = store.workspace.listTools({ sourceKind: "builtin" });
      assert.equal(tools.length, BUILTIN_A2UI_TOOLS.length);
      assert.deepEqual(
        tools.map((t) => t.id).sort(),
        ["keyline.clipboard-history", "keyline.diff", "keyline.json-viewer", "keyline.qr-code"],
      );

      // Disabling a builtin tool is preserved across re-sync
      store.workspace.setToolEnabled("keyline.diff", false);
      store.workspace.syncBuiltinTools(
        BUILTIN_A2UI_TOOLS.map((t) => ({ id: t.id, title: t.title, description: t.description, enabled: true })),
      );
      assert.equal(store.workspace.getTool("keyline.diff").enabled, false);

      // Simulate an upgraded user_version=10 DB with empty/stale legacy builtin rows
      store.workspace.syncBuiltinTools([
        { id: "keyline.hosts", title: "Hosts", enabled: true },
        { id: "keyline.diff", title: "文本对比", enabled: true },
      ]);
      store.workspace.setToolEnabled("keyline.diff", false);
      store.workspace.setToolLauncherVisibility("keyline.diff", false);
    } finally {
      store.close();
    }

    // Reopening the upgraded DB must re-seed all official built-in A2UI tools,
    // prune retired legacy builtins, and preserve user toggles.
    const reopened = new AgentStore(dir);
    try {
      const reopenedTools = reopened.workspace.listTools({ sourceKind: "builtin" });
      assert.deepEqual(
        reopenedTools.map((t) => t.id).sort(),
        ["keyline.clipboard-history", "keyline.diff", "keyline.json-viewer", "keyline.qr-code"],
      );
      assert.equal(reopened.workspace.findTool("keyline.hosts"), undefined);
      assert.equal(reopened.workspace.getTool("keyline.diff").enabled, false);
      assert.equal(reopened.workspace.getTool("keyline.diff").showInLauncher, false);
    } finally {
      reopened.close();
    }

    // Also verify an upgraded DB whose tool_registry was completely empty is auto-seeded
    const rawDb = new DatabaseSync(join(dir, "agent.sqlite"));
    try {
      rawDb.exec("DELETE FROM tool_registry;");
    } finally {
      rawDb.close();
    }
    const reopenedEmpty = new AgentStore(dir);
    try {
      assert.equal(reopenedEmpty.workspace.listTools({ sourceKind: "builtin" }).length, BUILTIN_A2UI_TOOLS.length);
    } finally {
      reopenedEmpty.close();
    }

    const qrRes = runBuiltinToolHeadless("keyline.qr-code", { text: "https://keyline.dev" });
    assert.equal(qrRes.artifacts.length, 1);
    assert.equal(qrRes.artifacts[0]?.mimeType, "image/svg+xml");
    assert.match(qrRes.artifacts[0]?.text ?? "", /<svg/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Interactive A2UI micro-tool runs stateful 0-Token init -> userAction -> close inside --permission sandbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-a2ui-session-"));
  try {
    const pkgDir = join(dir, "counter-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
      slug: "a2ui-counter",
      title: "交互计数器",
      description: "验证会话级 A2UI 微工具",
      version: "1.0.0",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: [],
      inputSchema: { type: "object", properties: { start: { type: "number" } } },
    }), "utf8");
    writeFileSync(join(pkgDir, "command.mjs"), `
function build(count) {
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["val", "btn"] },
      { id: "val", type: "Text", text: { path: "/label" } },
      { id: "btn", type: "Button", label: "+1", action: { name: "inc" } }
    ],
    dataModel: { count, label: "Count: " + count },
  };
}
export async function render(input) {
  return build(Number(input?.start ?? 0));
}
export async function onAction(action, state) {
  const cur = Number(state?.count ?? 0);
  const next = action.actionName === "inc" ? cur + 1 : cur;
  return {
    ...build(next),
    effects: [{ type: "toast", tone: "ok", text: "Updated to " + next }],
  };
}
export default render;
`, "utf8");

    const store = new AgentStore(join(dir, "agent-data"));
    const engine = new AgentEngine(store, async () => ({}), () => {});
    try {
      const toolInput = importMicroToolPackage(pkgDir, join(store.dataDir, "micro-tools"), "agent_authored");
      assert.equal(toolInput.hasCustomView, true);
      const saved = store.workspace.upsertTool(toolInput);

      const initRes = await engine.handle("tool_a2ui_init", {
        toolId: saved.id,
        input: { start: 10 },
      });
      assert.ok(initRes.sessionId);

      let surface = applyA2UIMessages(null, initRes.messages);
      assert.equal(getDataAtPath(surface.dataModel, "/label"), "Count: 10");

      const actRes = await engine.handle("tool_a2ui_action", {
        sessionId: initRes.sessionId,
        action: {
          surfaceId: surface.surfaceId,
          actionName: "inc",
          sourceComponentId: "btn",
          context: {},
          dataModel: surface.dataModel,
        },
      });

      surface = applyA2UIMessages(surface, actRes.messages);
      assert.equal(getDataAtPath(surface.dataModel, "/label"), "Count: 11");
      assert.equal(actRes.effects?.[0]?.text, "Updated to 11");

      await engine.handle("tool_a2ui_close", { sessionId: initRes.sessionId });
    } finally {
      engine.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Partners can sandbox-test and save interactive A2UI micro-tools via MCP and ACP classifies them safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-author-tool-"));
  const store = new AgentStore(dir);
  let matterChangedCount = 0;
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    onMatterChanged: () => { matterChangedCount += 1; },
    listRunningAgentCounts: () => ({}),
  });
  try {
    const agent = store.workspace.listAgents()[0];
    const issued = await bridge.issueToken({
      runId: "run:author-1",
      channelId: "channel:general",
      agentId: agent.id,
      role: "owner",
      agent,
      taskDir: dir,
      cwd: dir,
    });
    const callMcp = async (name, args) => {
      const res = await fetch(issued.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${issued.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const json = await res.json();
      assert.equal(json.error, undefined, `MCP error for ${name}: ${JSON.stringify(json.error)}`);
      assert.equal(json.result?.isError, undefined);
      return JSON.parse(json.result.content[0].text);
    };

    const code = `
function render(val) {
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["t", "b"] },
      { id: "t", type: "Text", text: { path: "/out" } },
      { id: "b", type: "Button", label: "Flip", action: "flip" },
    ],
    data: { out: String(val).toUpperCase() },
  };
}
export async function init(input) { return render(input?.text || "ok"); }
export async function onAction(action) { return render(action.actionName); }
`;

    const tested = await callMcp("keyline_test_micro_tool", {
      slug: "upper-panel",
      title: "大写面板",
      ui: "a2ui",
      code,
      input: { text: "hello" },
      testAction: { actionName: "flip" },
    });
    assert.equal(tested.output.ok, true);
    assert.equal(tested.output.ui, "a2ui");
    assert.ok(tested.a2ui.messages.length >= 2);
    assert.ok(tested.actionResult.messages.length >= 2);

    const saved = await callMcp("keyline_save_micro_tool", {
      slug: "upper-panel",
      title: "大写面板",
      description: "测试自动上架 A2UI 工具",
      ui: "a2ui",
      code,
    });
    assert.equal(saved.saved, true);
    assert.equal(saved.tool.hasCustomView, true);
    assert.equal(matterChangedCount, 1);
    assert.equal(store.workspace.getTool("upper-panel").title, "大写面板");

    assert.equal(classifyAcpPermissionRequest("mcp__keyline__keyline_test_micro_tool", {}, "workspace_write").decision, "allow");
    assert.equal(classifyAcpPermissionRequest("mcp__keyline__keyline_save_micro_tool", {}, "workspace_write").decision, "allow");
    assert.equal(classifyAcpPermissionRequest("mcp__keyline__keyline_save_micro_tool", {}, "readonly").decision, "reject");
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
