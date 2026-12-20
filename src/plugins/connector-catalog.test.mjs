import { rows, metadata } from "./provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tr } from "../shared/i18n.ts";

const { outputFiles } = await build({
  stdin:{contents:'export * from "./connector-catalog.ts"; export {setProviderUis} from "./provider-ui.ts"',resolveDir:new URL(".",import.meta.url).pathname},
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  external: ["react", "react-dom"], define: { "import.meta.env.DEV": "false" },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const catalog = module.exports;
catalog.setProviderUis(rows);
const github = catalog.accountPlugin("github");

test("settings and partner tiles preserve ordering, labels and legacy icons", () => {
  const settings = catalog.getPlatformCatalog(tr);
  const partners = catalog.getPartnerCatalog(tr);
  assert.deepEqual(settings.map(x => x.platform), ["github", "feishu", "wechat", "wecom", "dingtalk", "webhook"]);
  assert.deepEqual(partners.map(x => x.platform), ["wechat", "wecom", "feishu", "dingtalk", "webhook"]);
  for (const item of [...settings, ...partners]) {
    assert.ok(item.name && item.tagline && item.category && item.capabilities.length);
    assert.ok(catalog.PLATFORM_LOGOS[item.platform]);
  }
  assert.equal(catalog.sharesAccountBridge("github"), true);
  assert.equal(catalog.sharesAccountBridge("feishu"), true);
  assert.equal(catalog.accountPlugin("ext:github"), undefined);
  for (const row of rows) assert.equal(catalog.PLATFORM_LOGOS[row.platform], row.iconDataUrl);
  assert.equal(catalog.PLATFORM_LOGOS["ext:agent-wechat"], undefined);
});

test("disabled providers disappear and cross-provider authorization is rejected", () => {
  try {
    catalog.setProviderUis([]);
    assert.deepEqual(catalog.getPlatformCatalog(tr), []);
    assert.deepEqual(catalog.getPartnerCatalog(tr), []);
    assert.equal(catalog.accountPlugin("github"), undefined);
    assert.deepEqual(catalog.PLATFORM_LOGOS, {});
    const invalid = structuredClone(rows.find(x => x.platform === "feishu"));
    invalid.ui.qr.begin = "other_authorize";
    catalog.setProviderUis([invalid]);
    assert.equal(catalog.accountPlugin("feishu"), undefined);
  } finally {
    catalog.setProviderUis(rows);
  }
  assert.ok(catalog.accountPlugin("github"));
});

test("GitHub enforces PAT for creation only and preserves existing gh CLI or OAuth endpoints", () => {
  const form = { enabled: true, label: " Example ", pluginFields: github.read() };
  assert.throws(() => github.validate(github.endpointInput(form, tr), tr), /Personal Access Token/);
  form.pluginFields.githubToken = " test-only ";
  const payload = github.endpointInput(form, tr);
  github.validate(payload, tr);
  assert.equal(payload.identityKind, "user_oauth");
  assert.equal(payload.label, "Example");
  assert.deepEqual(payload.secrets, { githubToken: "test-only" });
  for (const githubAuthKind of ["gh_cli", "oauth"]) {
    const config = { githubAuthKind, githubApiBaseUrl: "https://example.org/api", githubWebBaseUrl: "https://example.org" };
    const edit = github.endpointInput({ ...form, endpointId: "existing", pluginFields: github.read({ config }) }, tr);
    github.validate(edit, tr);
    assert.deepEqual(edit.config, config);
    assert.equal(edit.secrets, undefined);
  }
});

test("GitHub plugin renders its fields and watcher counts independently of generic views", () => {
  const form = { enabled: true, label: "", pluginFields: github.read(), hasExistingSecret: true };
  const html = renderToStaticMarkup(React.createElement(github.Credentials, { form, onChange() {} }));
  assert.match(html, /Personal Access Token/);
  assert.match(html, /type="password"/);
  assert.match(html, /https:\/\/api.github.com/);
  const item = { githubWatcherCount: 12 };
  assert.match(renderToStaticMarkup(React.createElement(github.LiveStats, { item })), /12/);
  assert.match(github.deleteNotice(item, tr), /12/);
  assert.equal(github.deleteNotice({}, tr), null);
  for (const file of ["../settings/ConnectionsSettings.tsx", "../panels/PartnerConnectorsSection.tsx"]) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"),
      /github|wechat|wecom|dingtalk|feishu|webhook|slack|reddit|微信|飞书|钉钉/i);
  }
});

test("a delayed catalogue cannot restore a disabled account or its QR and automation handlers", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { syncProviderUis } from "./provider-sync.ts";
        export { providerUnavailable } from "./provider-ui.ts";
        export { onboardingPlatform, parsePluginQr } from "./connector-model.ts";
        export { automationSource } from "./automation.ts";
      `,
      resolveDir: new URL(".", import.meta.url).pathname,
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["react", "@tauri-apps/api/*"], define: {"import.meta.env.DEV": "false"},
  });
  const handlers = new Map();
  const pending = [];
  const core = {
    isTauri: () => true,
    invoke: (command, {method}) => {
      assert.equal(command, "agent_workspace_rpc");
      assert.equal(method, "connector_provider_ui_list");
      return new Promise((resolve, reject) => pending.push({resolve, reject}));
    },
  };
  const event = {listen: async (name, callback) => handlers.set(name, callback)};
  const window = {setTimeout, clearTimeout, addEventListener: (name, callback) => handlers.set(name, callback)};
  const require = createRequire(import.meta.url);
  const bridge = id => id === "@tauri-apps/api/core" ? core : id === "@tauri-apps/api/event" ? event : require(id);
  const module = {exports: {}};
  new Function("require", "module", "exports", "window", outputFiles[0].text)(bridge, module, module.exports, window);
  const ui = module.exports;
  const loaded = ui.syncProviderUis();
  pending.shift().resolve(rows);
  await loaded;
  assert.ok(ui.automationSource("feishu_bitable"));
  assert.equal(ui.onboardingPlatform("feishu"), "feishu");
  handlers.get("focus")();
  handlers.get("plugin-capabilities-changed")();
  pending.pop().resolve([]);
  pending.pop().resolve(rows);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.providerUnavailable("feishu"), true);
  assert.equal(ui.providerUnavailable("ext:agent-wechat"), false);
  assert.equal(ui.onboardingPlatform("feishu"), null);
  assert.ok(!ui.parsePluginQr("feishu_oauth"));
  assert.ok(!ui.automationSource("feishu_bitable"));
  handlers.get("plugin-capabilities-changed")();
  pending.shift().resolve(rows);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.providerUnavailable("feishu"), false);
  assert.ok(ui.parsePluginQr("feishu_oauth"));
  assert.ok(ui.automationSource("feishu_bitable"));
});

test("packaged providers keep one versioned tile in each eligible view alongside old marketplace connectors", () => {
  const providers = rows.map(({platform}) => ({
    platform, providerApi: 1, isBuiltin: false, pluginSlug: "provider-" + platform,
    pluginVersion: "1.0.0", name: "metadata only", role: "im_chat",
  }));
  const extension = {
    platform: "ext:keyline-connector-email", isBuiltin: false, pluginVersion: "v2.0.1",
    pluginSlug: "keyline-connector-email", name: "Email", capabilities: [], role: "feed",
  };
  for (const view of [catalog.getPlatformCatalog(tr), catalog.getPartnerCatalog(tr)]) {
    const merged = catalog.mergePlatformCatalog(view, [...providers, extension, extension], tr);
    assert.deepEqual(merged.map(x => x.platform), [...view.map(x => x.platform), extension.platform]);
    assert.ok(!merged.some(x => x.name === "metadata only"));
  }
  assert.equal(catalog.usesProviderUi(providers[0]), true);
  assert.equal(catalog.pluginVersionLabel(providers[0], tr), " · 插件 v1.0.0");
  assert.equal(catalog.usesProviderUi(extension), false);
  assert.equal(catalog.pluginVersionLabel(extension, tr), " · 插件 v2.0.1");
  assert.equal(catalog.pluginVersionLabel({isBuiltin: true}, tr), "");
  assert.equal(catalog.usesProviderUi({isBuiltin: true}), true);
  const previous = providers.map(({providerApi, ...meta}) => ({...meta, isBuiltin: true}));
  assert.deepEqual(catalog.mergePlatformCatalog([], providers, tr), []);
  assert.deepEqual(catalog.mergePlatformCatalog([], previous, tr), []);
  assert.equal(catalog.pluginVersionLabel(previous[0], tr), " · 插件 v1.0.0");
});

test("every installed platform has exactly one credential editor, including providers with legacy schema fields", () => {
  assert.equal(metadata.length, 6);
  for (const meta of metadata) {
    const ui = rows.find(row => row.platform === meta.platform).ui;
    assert.notEqual(Boolean(ui.endpoint), catalog.usesGenericFields(meta.platform, meta), meta.platform);
  }
  assert.equal(catalog.usesGenericFields("ext:legacy", {}), true);
});
