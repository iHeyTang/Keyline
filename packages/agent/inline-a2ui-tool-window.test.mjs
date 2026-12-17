import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseInlineA2UIToolEmbed } from "./a2ui.ts";
import { BUILTIN_TOOL_SYNC_ITEMS } from "./builtin-tools.ts";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { renderInlineBlocksForExternalText } from "./text-sanitize.ts";

async function mcpRpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

async function callMcpTool(url, token, name, args = {}) {
  const json = await mcpRpc(url, token, "tools/call", { name, arguments: args });
  assert.equal(json.error, undefined, `MCP error for ${name}: ${JSON.stringify(json.error)}`);
  assert.equal(json.result?.isError, undefined, `MCP tool error for ${name}: ${JSON.stringify(json.result)}`);
  return JSON.parse(json.result.content[0].text);
}

test("keyline_render_tool renders builtin & custom A2UI tool mini-windows, persists embeds, and respects permissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-inline-tool-win-"));
  const store = new AgentStore(dir);
  store.workspace.syncBuiltinTools(BUILTIN_TOOL_SYNC_ITEMS);

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
  });

  try {
    const org = store.workspace.listOrganizations()[0];
    const restrictedAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "纯展示伙伴",
      description: "未开启自定义扩展权限的伙伴",
      systemPrompt: "测试",
      extensionIds: [],
      mcpPolicy: { team: false, artifacts: true, memoryRead: false, memoryWrite: false, extensions: false, partnerAdmin: false },
    });

    const fullAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "研发伙伴",
      description: "已开启全部小工具权限",
      systemPrompt: "测试",
      extensionIds: ["*"],
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
    });

    // Install official community A2UI tool records to verify alias/trigger resolution
    const officialTools = [
      { id: "tool:json-viewer", slug: "json-viewer", title: "JSON 工具", triggers: ["json"] },
      { id: "tool:text-diff", slug: "text-diff", title: "文本对比", triggers: ["diff"] },
      { id: "tool:qr-code", slug: "qr-code", title: "二维码工具", triggers: ["url", "qr_generate", "qr_decode"] },
      { id: "tool:color-picker", slug: "color-picker", title: "颜色取色与对比", triggers: ["color"] },
      { id: "tool:calc-converter", slug: "calc-converter", title: "速算与单位换算", triggers: ["calc"] },
    ];
    for (const spec of officialTools) {
      store.workspace.upsertTool({
        id: spec.id,
        slug: spec.slug,
        title: spec.title,
        description: spec.title,
        sourceKind: "community_package",
        version: "1.0.0",
        hasCustomView: true,
        enabled: true,
        triggers: spec.triggers,
      });
    }

    const restrictedGrant = await bridge.issueToken({
      runId: "run:render-restricted",
      channelId: "channel:general",
      agentId: restrictedAgent.id,
      role: "worker",
      agent: restrictedAgent,
      taskDir: dir,
      cwd: dir,
    });

    const fullGrant = await bridge.issueToken({
      runId: "run:render-full",
      channelId: "channel:general",
      agentId: fullAgent.id,
      role: "worker",
      agent: fullAgent,
      taskDir: dir,
      cwd: dir,
    });

    // 1. Even with extensions=false, keyline_render_tool is listed and works for built-in A2UI tools (clipboard-history)
    const listed = await mcpRpc(restrictedGrant.url, restrictedGrant.token, "tools/list");
    const renderDesc = listed.result.tools.find((t) => t.name === "keyline_render_tool");
    assert.ok(renderDesc, "keyline_render_tool should be exposed to every partner");
    assert.equal(renderDesc.annotations?.readOnlyHint, true);

    const renderedClip = await callMcpTool(restrictedGrant.url, restrictedGrant.token, "keyline_render_tool", {
      toolId: "clipboard",
      title: "剪贴板记录",
    });
    assert.equal(renderedClip.toolId, "keyline.clipboard-history");

    // 2. Render JSON tool from raw JSON text (alias 'json' resolves to installed tool:json-viewer)
    const manifestJson = JSON.stringify({
      version: "1.0.0",
      versionCode: 41,
      minVersionCode: 0,
      size: 18821060,
      md5: "5f8c30a1e8b0a1cc2f",
    });
    const renderedJson = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "json",
      title: "android_manifest_official",
      input: { text: manifestJson },
    });
    assert.equal(renderedJson.toolId, "tool:json-viewer");
    assert.equal(renderedJson.title, "android_manifest_official");
    assert.match(renderedJson.subtitle, /JSON · 5 字段/);
    assert.match(renderedJson.embedSnippet, /^```a2ui\n/);

    // Embed persists in SQLite and round-trips through parseInlineA2UIToolEmbed
    const persisted = store.workspace.getToolEmbed(renderedJson.embedId);
    assert.ok(persisted);
    assert.equal(persisted.toolId, "tool:json-viewer");
    assert.equal(persisted.input.text, manifestJson);
    assert.match(persisted.fallbackMarkdown ?? "", /"versionCode": 41/);

    const innerJson = renderedJson.embedSnippet.replace(/^```a2ui\n/, "").replace(/\n```$/, "");
    const parsedSpec = parseInlineA2UIToolEmbed(innerJson);
    assert.ok(parsedSpec);
    assert.equal(parsedSpec.embedId, renderedJson.embedId);
    assert.equal(parsedSpec.toolId, "tool:json-viewer");

    // External channel degradation resolves the persisted embed into clean formatted JSON
    const degraded = renderInlineBlocksForExternalText(
      `配置如下：\n\n${renderedJson.embedSnippet}`,
      { resolveToolEmbed: (id) => store.workspace.getToolEmbed(id) },
    );
    assert.ok(!degraded.includes(renderedJson.embedId));
    assert.match(degraded, /"version": "1\.0\.0"/);
    assert.match(degraded, /"versionCode": 41/);

    // 3. Render JSON tool directly from inputFilePath (zero redundant tokens!)
    const sampleFile = join(dir, "release-config.json");
    writeFileSync(sampleFile, JSON.stringify({ channel: "official", enabled: true }), "utf8");
    const renderedFile = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "json-viewer",
      inputFilePath: "release-config.json",
    });
    assert.equal(renderedFile.title, "release-config.json");
    const persistedFile = store.workspace.getToolEmbed(renderedFile.embedId);
    assert.ok(persistedFile?.input.text?.includes('"channel":"official"'));

    // 4. Render broken JSON still succeeds so the mini-window offers 1-click repair
    const renderedBroken = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "json-viewer",
      input: { text: "{ version: '1.0.0', }" },
    });
    assert.match(renderedBroken.subtitle, /待修复/);

    // 5. Render Diff, QR, Color, Calc installed marketplace tools via short aliases
    const renderedDiff = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "diff",
      title: "版本对比",
      input: { old: "v1\nline2", new: "v2\nline2\nline3" },
    });
    assert.equal(renderedDiff.toolId, "tool:text-diff");
    assert.match(renderedDiff.subtitle, /\+\d+ \/ -\d+ 行/);
    assert.equal(store.workspace.getToolEmbed(renderedDiff.embedId)?.input.before, "v1\nline2");

    const renderedQr = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "qr",
      title: "下载链接",
      input: { text: "https://keyline.example.com/download" },
    });
    assert.equal(renderedQr.toolId, "tool:qr-code");
    assert.match(renderedQr.subtitle, /二维码/);

    const renderedColor = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "color",
      input: { color: "#2563EB" },
    });
    assert.equal(renderedColor.toolId, "tool:color-picker");
    assert.match(renderedColor.subtitle, /#2563EB/);

    const renderedCalc = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: "calc",
      input: { expression: "40 + 2" },
    });
    assert.equal(renderedCalc.toolId, "tool:calc-converter");
    assert.equal(renderedCalc.subtitle, "= 42");

    // 6. Custom A2UI micro-tool: blocked for restricted agent, allowed for authorized agent
    const customDir = join(dir, "custom-a2ui-tool");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "release-card",
      title: "发布状态小窗",
      version: "1.0.0",
      description: "测试自定义 A2UI 小窗",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: [],
    }), "utf8");
    writeFileSync(join(customDir, "command.mjs"), `
export function init(input, ctx) {
  return {
    rootId: "root",
    layout: ctx.presentation === "inline" ? "compact" : "panel",
    components: [
      { id: "root", type: "Card", title: "发布检查", children: ["txt"] },
      { id: "txt", type: "Text", text: "mode=" + ctx.presentation + " env=" + String(input?.env ?? "prod") },
    ],
    dataModel: { presentation: ctx.presentation },
  };
}
`, "utf8");

    const customTool = store.workspace.upsertTool({
      id: "tool:release-card",
      slug: "release-card",
      title: "发布状态小窗",
      description: "测试自定义 A2UI 小窗",
      sourceKind: "agent_authored",
      version: "1.0.0",
      packageDir: customDir,
      hasCustomView: true,
      enabled: true,
    });

    const schemaOnlyTool = store.workspace.upsertTool({
      id: "tool:headless-only",
      slug: "headless-only",
      title: "无界面工具",
      description: "仅支持 headless",
      sourceKind: "agent_authored",
      version: "1.0.0",
      hasCustomView: false,
      enabled: true,
    });

    // Restricted partner cannot render custom micro-tool
    const blockedRes = await mcpRpc(restrictedGrant.url, restrictedGrant.token, "tools/call", {
      name: "keyline_render_tool",
      arguments: { toolId: customTool.id, input: { env: "staging" } },
    });
    assert.ok(blockedRes.error || blockedRes.result?.isError, "restricted agent should be rejected for custom tools");
    const blockedText = blockedRes.error?.message ?? blockedRes.result?.content?.[0]?.text ?? "";
    assert.match(blockedText, /权限|授权/);

    // Authorized partner can render custom A2UI micro-tool, but headless-only tool is rejected cleanly
    const renderedCustom = await callMcpTool(fullGrant.url, fullGrant.token, "keyline_render_tool", {
      toolId: customTool.slug,
      title: "预发检查小窗",
      input: { env: "staging" },
    });
    assert.equal(renderedCustom.toolId, customTool.id);
    assert.equal(renderedCustom.title, "预发检查小窗");

    const headlessErr = await mcpRpc(fullGrant.url, fullGrant.token, "tools/call", {
      name: "keyline_render_tool",
      arguments: { toolId: schemaOnlyTool.id },
    });
    assert.ok(headlessErr.error || headlessErr.result?.isError, "headless schema-only tool should be rejected");
    const headlessText = headlessErr.error?.message ?? headlessErr.result?.content?.[0]?.text ?? "";
    assert.match(headlessText, /Schema|keyline_run_tool/);

    // 7. Permission classifier auto-allows keyline_render_tool even in readonly mode
    const perm = classifyRuntimePermissionAction("mcp__keyline__keyline_render_tool", "execute", {}, "readonly");
    assert.equal(perm.decision, "allow");

    // 8. Engine RPCs: tool_embed_get retrieves saved embed & tool_a2ui_init(presentation:'inline')
    // passes ctx.presentation='inline' without inflating humanRunCount or broadcasting snapshots!
    let publishCount = 0;
    const engine = new AgentEngine(store, async () => ({}), () => { publishCount += 1; });
    try {
      const rpcEmbed = await engine.handle("tool_embed_get", { embedId: renderedCustom.embedId });
      assert.equal(rpcEmbed?.toolId, customTool.id);
      assert.deepEqual(rpcEmbed?.input, { env: "staging" });

      const beforeHumanCount = store.workspace.getTool(customTool.id).humanRunCount;
      const beforePublishes = publishCount;
      const initRes = await engine.handle("tool_a2ui_init", {
        toolId: customTool.id,
        input: { env: "staging" },
        presentation: "inline",
      });
      assert.ok(initRes?.sessionId);
      const createMsg = initRes.messages.find((m) => "createSurface" in m);
      assert.equal(createMsg?.createSurface?.layout, "compact");
      const dataMsg = initRes.messages.find((m) => "updateDataModel" in m);
      assert.equal(dataMsg?.updateDataModel?.value?.presentation, "inline");
      assert.equal(
        store.workspace.getTool(customTool.id).humanRunCount,
        beforeHumanCount,
        "passive inline mount must not inflate humanRunCount",
      );
      assert.equal(publishCount, beforePublishes, "passive inline mount must not trigger snapshot broadcast storm");
      await engine.handle("tool_a2ui_close", { sessionId: initRes.sessionId });
    } finally {
      await engine.close();
    }
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
