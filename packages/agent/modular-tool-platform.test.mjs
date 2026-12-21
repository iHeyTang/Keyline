import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import {
  filterPermittedA2UIEffects,
  MicroToolA2UISessionManager,
} from "./micro-tool-runner.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";
import { AgentStore } from "./store.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import {
  findToolForTrigger,
  matchBuiltinContextToolTriggers,
} from "../../src/shared/tool-triggers.ts";

test("filterPermittedA2UIEffects enforces strict permission gating for host_* effects", () => {
  const allEffects = [
    { type: "toast", text: "ok" },
    { type: "copy_text", text: "hello" },
    { type: "host_clipboard_read", mode: "text", afterAction: "on_clip" },
    { type: "host_sample_color", afterAction: "on_color" },
    { type: "host_decode_qr", dataUrl: "data:image/png;base64,AA==", afterAction: "on_qr" },
    { type: "host_search_files", query: "readme", afterAction: "on_files" },
    { type: "host_open_path", path: "/tmp/a", reveal: true },
  ];

  // Empty permissions: only non-host effects pass; blocked host_* effects degrade to error toasts
  const noneAllowed = filterPermittedA2UIEffects(allEffects, new Set());
  assert.deepEqual(
    noneAllowed.filter((e) => e.type !== "toast" || e.tone !== "error").map((e) => e.type),
    ["toast", "copy_text"],
  );
  assert.equal(noneAllowed.filter((e) => e.type === "toast" && e.tone === "error").length, 5);

  // Selective permissions
  const selective = filterPermittedA2UIEffects(allEffects, new Set(["clipboard:read", "system:color-sampler"]));
  assert.deepEqual(
    selective.filter((e) => e.type !== "toast" || e.tone !== "error").map((e) => e.type),
    [
      "toast",
      "copy_text",
      "host_clipboard_read",
      "host_sample_color",
    ],
  );
  assert.equal(selective.filter((e) => e.type === "toast" && e.tone === "error").length, 3);

  // All elevated host permissions granted
  const full = filterPermittedA2UIEffects(allEffects, new Set([
    "clipboard:read",
    "system:color-sampler",
    "system:qr-decode",
    "system:files-search",
    "system:files-open",
  ]));
  assert.deepEqual(full.map((e) => e.type), allEffects.map((e) => e.type));
});

test("MicroToolA2UISessionManager gates host_* effects according to tool manifest permissions", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-a2ui-host-gate-");
  const pendingChildren = trackChildProcesses(t, dir, onCleanup);
  const sessions = new MicroToolA2UISessionManager(process.execPath);
  onCleanup(() => sessions.closeAll());
  const pkgUnauth = join(dir, "unauth-tool");
  mkdirSync(pkgUnauth, { recursive: true });
  writeFileSync(join(pkgUnauth, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "unauth-sampler",
    title: "未授权取色",
    description: "测试权限拦截",
    version: "1.0.0",
    entry: "tool.mjs",
    ui: "a2ui",
    permissions: [],
  }), "utf8");
  writeFileSync(join(pkgUnauth, "tool.mjs"), `
export function init() {
return {
  rootId: "root",
  components: [{ id: "root", type: "Text", text: "ready" }],
  dataModel: {},
  effects: [
    { type: "toast", text: "hi" },
    { type: "host_sample_color", afterAction: "picked" },
    { type: "host_open_path", path: "/etc/hosts" },
  ],
};
}
`, "utf8");

  const pkgAuth = join(dir, "auth-tool");
  mkdirSync(pkgAuth, { recursive: true });
  writeFileSync(join(pkgAuth, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    slug: "auth-sampler",
    title: "已授权取色",
    description: "测试权限放行",
    version: "1.0.0",
    entry: "tool.mjs",
    ui: "a2ui",
    permissions: ["system:color-sampler"],
  }), "utf8");
  writeFileSync(join(pkgAuth, "tool.mjs"), `
export function init() {
return {
  rootId: "root",
  components: [{ id: "root", type: "Text", text: "ready" }],
  dataModel: {},
  effects: [
    { type: "host_sample_color", afterAction: "picked" },
    { type: "host_open_path", path: "/etc/hosts" },
  ],
};
}
`, "utf8");

  const makeRecord = (slug, pkgDir, permissions) => ({
    id: `tool:${slug}`,
    slug,
    title: slug,
    description: slug,
    sourceKind: "community_package",
    version: "1.0.0",
    packageDir: pkgDir,
    hasCustomView: true,
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permissions,
    showInLauncher: true,
    enabled: true,
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const unauthInit = await sessions.initSession(makeRecord("unauth-sampler", pkgUnauth, []), {}, { rootDataDir: join(dir, "data") });
  assert.deepEqual(
    unauthInit.effects.filter((e) => e.type !== "toast" || e.tone !== "error").map((e) => e.type),
    ["toast"],
  );
  assert.equal(unauthInit.effects.filter((e) => e.type === "toast" && e.tone === "error").length, 2);

  const authInit = await sessions.initSession(makeRecord("auth-sampler", pkgAuth, ["system:color-sampler"]), {}, { rootDataDir: join(dir, "data") });
  assert.deepEqual(
    authInit.effects.filter((e) => e.type !== "toast" || e.tone !== "error").map((e) => e.type),
    ["host_sample_color"],
  );
  assert.equal(authInit.effects.filter((e) => e.type === "toast" && e.tone === "error").length, 1);

  await Promise.all([sessions.closeAll(), sessions.closeAll()]);
  assert.equal(pendingChildren().length, 0, "closing both sessions must release their processes");
});

test(".kplugin contributes.microTools supports WebView & A2UI tools end-to-end via PluginRegistry and AgentEngine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-plugin-microtool-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    // 1. Reject WebView micro-tool missing ui:webview permission
    const badDir = join(dir, "bad-webview-plugin");
    mkdirSync(join(badDir, "ui"), { recursive: true });
    writeFileSync(join(badDir, "plugin.mjs"), "export default {};\n", "utf8");
    writeFileSync(join(badDir, "ui", "index.html"), "<!doctype html><html><body>Hi</body></html>", "utf8");
    writeFileSync(join(badDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1,
      kind: "plugin",
      slug: "bad-webview-tool",
      name: "Bad WebView Tool",
      version: "1.0.0",
      category: "效率工具",
      tagline: "Missing ui:webview permission",
      riskLevel: "standard",
      runtime: { mode: "sandbox-fn", transport: "stdio", entry: "plugin.mjs", permissions: [] },
      contributes: {
        microTools: [
          { slug: "bad-tool", title: "Bad", description: "Bad", entry: "ui/index.html", ui: "webview" },
        ],
      },
    }), "utf8");
    assert.throws(() => engine.plugins.inspectImport({ directoryPath: badDir }), /ui:webview/);

    // 2. Pack & import a valid WebView micro-tool .kplugin
    const goodDir = join(dir, "good-webview-plugin");
    mkdirSync(join(goodDir, "ui"), { recursive: true });
    writeFileSync(join(goodDir, "plugin.mjs"), "export default {};\n", "utf8");
    writeFileSync(join(goodDir, "ui", "index.html"), "<!doctype html><html><head><title>Compressor</title></head><body><h1>Canvas Ready</h1></body></html>", "utf8");
    writeFileSync(join(goodDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1,
      kind: "plugin",
      slug: "keyline-demo-compressor",
      name: "Demo Image Compressor",
      version: "1.0.0",
      category: "效率工具",
      tagline: "Local canvas image compressor",
      riskLevel: "standard",
      runtime: { mode: "sandbox-fn", transport: "stdio", entry: "plugin.mjs", permissions: ["ui:webview"] },
      contributes: {
        microTools: [
          {
            slug: "image-compressor",
            title: "图片压缩",
            description: "本地离线压缩图片",
            entry: "ui/index.html",
            ui: "webview",
            triggers: ["image"],
            keywords: ["image", "compress", "webp"],
            defaultWindowSize: { width: 820, height: 640 },
          },
        ],
      },
    }), "utf8");

    const packed = packKeylinePluginDir(goodDir);
    const installed = await engine.plugins.importPlugin({ archiveBuffer: packed.archive });
    assert.equal(installed.slug, "keyline-demo-compressor");

    // 3. Engine tools_list merges the plugin micro-tool with uiKind="webview" and triggers=["image"]
    const listedTools = await engine.handle("tools_list", {});
    const found = listedTools.find((t) => t.id === "plugin:keyline-demo-compressor:image-compressor");
    assert.ok(found, "Plugin micro-tool must appear in tools_list");
    assert.equal(found.sourceKind, "plugin");
    assert.equal(found.uiKind, "webview");
    assert.equal(found.pluginSlug, "keyline-demo-compressor");
    assert.equal(found.pluginToolSlug, "image-compressor");
    assert.deepEqual(found.triggers, ["image"]);

    // 4. Engine plugin_micro_tool_html renders sandboxed HTML with standalone host bridge
    const htmlRes = await engine.handle("plugin_micro_tool_html", {
      pluginSlug: "keyline-demo-compressor",
      toolSlug: "image-compressor",
    });
    assert.match(htmlRes.html, /Canvas Ready/);
    assert.match(htmlRes.html, /window\.keylinePlugin/);
    assert.match(htmlRes.html, /getInitialInput/);
    assert.match(htmlRes.html, /copyImage/);
    assert.match(htmlRes.html, /saveFile/);

    // 5. Declarative trigger lookup resolves the plugin micro-tool automatically
    const matchedImageTool = findToolForTrigger(listedTools, "image");
    assert.equal(matchedImageTool?.id, found.id);

    // 6. Disabling the plugin removes its micro-tool from tools_list
    await engine.plugins.togglePlugin("keyline-demo-compressor", false);
    const afterDisable = await engine.handle("tools_list", {});
    assert.equal(afterDisable.some((t) => t.id === found.id), false);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Context tool triggers dynamically match installed marketplace tools and stay empty when none installed", () => {
  // Without any JSON / QR / Diff tools installed, no broken handoffs are suggested
  const none = matchBuiltinContextToolTriggers({
    selectedText: '{"hello":"world"}',
    hasImage: false,
    tools: [],
  });
  assert.equal(none.length, 0);

  // When marketplace tools declare triggers, they are matched automatically
  const installed = [
    {
      id: "tool:json-viewer",
      slug: "json-viewer",
      title: "JSON 工具",
      description: "JSON",
      sourceKind: "community_package",
      version: "1.0.0",
      hasCustomView: true,
      inputSchema: {},
      outputSchema: {},
      permissions: [],
      showInLauncher: true,
      enabled: true,
      humanRunCount: 0,
      agentRunCount: 0,
      createdAt: 0,
      updatedAt: 0,
      triggers: ["json"],
    },
    {
      id: "tool:qr-code",
      slug: "qr-code",
      title: "二维码工具",
      description: "QR",
      sourceKind: "community_package",
      version: "1.0.0",
      hasCustomView: true,
      inputSchema: {},
      outputSchema: {},
      permissions: [],
      showInLauncher: true,
      enabled: true,
      humanRunCount: 0,
      agentRunCount: 0,
      createdAt: 0,
      updatedAt: 0,
      triggers: ["url", "qr_generate", "qr_decode"],
    },
  ];

  const jsonHits = matchBuiltinContextToolTriggers({
    selectedText: '{"hello":"world"}',
    hasImage: false,
    tools: installed,
  });
  assert.equal(jsonHits.length, 1);
  assert.equal(jsonHits[0].toolId, "tool:json-viewer");

  const urlHits = matchBuiltinContextToolTriggers({
    selectedText: "https://keyline.dev/marketplace",
    hasImage: false,
    tools: installed,
  });
  assert.equal(urlHits.length, 1);
  assert.equal(urlHits[0].toolId, "tool:qr-code");

  const imgHits = matchBuiltinContextToolTriggers({
    selectedText: "",
    hasImage: true,
    tools: installed,
  });
  assert.equal(imgHits.length, 1);
  assert.equal(imgHits[0].toolId, "tool:qr-code");
});
