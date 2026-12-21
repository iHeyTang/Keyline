import { rows } from "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tr } from "../shared/i18n.ts";
import { connectorModel } from "../plugins/connector-model.ts";
import { parseAgentSnippetBlock } from "./agent-snippets.ts";
import { partnerPlatformRows } from "./partner-connection-platforms.ts";

const model = connectorModel("feishu");

test("shared credentials keep the active endpoint domain and do not overwrite an omitted secret", () => {
  const domain = "https://open.larksuite.com";
  const fields = model.read({ externalAppId: "cli_example", config: { domain } });
  const form = { endpointId: "original", enabled: true, label: "Team", pluginFields: fields };
  const settings = model.endpointInput(form, ["ou_example"], tr);
  const partner = model.serialize(fields);
  assert.equal(settings.endpointId, form.endpointId);
  assert.equal(settings.externalAppId, partner.externalAppId);
  assert.equal(settings.config.domain, domain);
  assert.deepEqual(settings.config.ownerCanonicalIds, ["ou_example"]);
  assert.deepEqual(settings.secrets, partner.secrets);
  assert.equal(Object.hasOwn(partner.secrets, "appSecret"), false);
  assert.equal(model.read().domain, "https://open.feishu.cn");
  assert.equal(model.serialize({...fields, appSecret:" sample "}).secrets.appSecret, "sample");
});

test("legacy and declared QR cards only invoke the plugin's fixed authorization methods", () => {
  const parse = card => parseAgentSnippetBlock(JSON.stringify({
    sessionId: "session", endpointId: "account", verificationUri: "https://example.org/qr",
    scopes: ["read"], region: "lark", method: "not_a_method", ...card,
  }));
  const [card] = parse({type:"feishu_oauth"});
  assert.equal(card.platform, "feishu");
  assert.equal(model.cardName(card), "Lark");
  assert.deepEqual(model.cardArgs(card), {feishuRegion:"lark"});
  assert.deepEqual(model.authorization.begin(card,"partner"), {
    method:"feishu_oauth_begin", args:{endpointId:"account",agentId:"partner",scopes:["read"]},
  });
  assert.deepEqual(model.authorization.poll(card.sessionId), {method:"feishu_oauth_poll",args:{sessionId:"session"}});
  assert.equal(parse({type:"connector_qr",platform:"wechat",flow:"feishu_user_oauth"})?.length ?? 0, 0);
  for (const path of ["./AgentSnippetCard.tsx","./agent-snippets.ts","../settings/ConnectionsSettings.tsx","./PartnerConnectorsSection.tsx"]) {
    assert.doesNotMatch(readFileSync(new URL(path,import.meta.url),"utf8"), /feishu|larksuite|飞书/i);
  }
});

async function loadComponents(path) {
  const {outputFiles} = await build({
    stdin:{contents:'export * from '+JSON.stringify(path)+'; export {setProviderUis} from "../plugins/provider-ui.ts"',resolveDir:new URL(".",import.meta.url).pathname},
    bundle:true, write:false, format:"cjs", platform:"node", jsx:"automatic", external:["react","react-dom"],
    loader:{".css":"empty",".svg":"empty",".png":"empty"}, logLevel:"silent", define:{"import.meta.env.DEV":"false"},
  });
  const module = {exports:{}};
  new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
  module.exports.setProviderUis(rows);
  return module.exports;
}

test("MCP account tiles prefer the installed image before and after authorization", async () => {
  const { StandaloneAccountItem } = await loadComponents("../settings/StandaloneAccounts.tsx");
  const icon = "data:image/svg+xml;base64,PHN2Zy8+";
  for (const connected of [true, false]) {
    const render = iconDataUrl => renderToStaticMarkup(React.createElement(StandaloneAccountItem, {
      item: { plugin: { slug: "demo", name: "Demo", iconDataUrl }, account: { title: "Demo" }, identity: { connected } },
      onOpen() {},
    }));
    assert.ok(render(icon).includes(`src="${icon}"`));
    assert.match(render(undefined), /src="data:image\/svg\+xml;utf8,/);
    assert.doesNotMatch(render("https://example.org/icon.png"), /example\.org/);
  }
});

test("both plugin settings views render credentials and the Lark selector", async () => {
  const plugin = (await loadComponents("../plugins/connectors.ts")).connectorPlugin("feishu");
  for (const scope of ["settings","partner"]) {
    const render = (component, props) => renderToStaticMarkup(React.createElement(component, {scope,onChange:()=>{},...props}));
    const fields = model.read({externalAppId:"cli_test",config:{domain:"https://open.larksuite.com"}});
    const html = render(plugin.Credentials, {fields,hasExistingSecret:true});
    assert.match(html, /cli_test/);
    assert.match(html, /type="password"/);
    assert.match(render(plugin.RegionPicker, {value:"lark"}), /aria-pressed="true"[^>]*>Lark/);
    if (scope === "partner") assert.match(render(plugin.AdvancedFields,{fields,ownerIds:"ou_me"}), /ou_me/);
  }
});

test("MCP setup distinguishes local authorization discovery, fallback and explicit selection", async () => {
  const { McpConnectionChoices } = await loadComponents("./McpAccountControls.tsx");
  const render = (options, discovery = true) => renderToStaticMarkup(React.createElement(McpConnectionChoices, {
    discovery, options, onRetry: assert.fail, onConnect: assert.fail,
  }));
  assert.match(render(), /正在检测本机授权/);
  assert.doesNotMatch(render(undefined, false), /本机|Codex/);
  for (const unavailable of [true, false]) {
    const html = render({ sources: [], unavailable });
    assert.match(html, unavailable ? /无法检测/ : /未找到/);
    assert.match(html, /在浏览器中授权/);
    assert.doesNotMatch(html, /使用已有授权/);
  }
  const sources = ["studio", "personal"].map(name => ({ provider: "codex", name }));
  const single = render({ sources: sources.slice(0, 1) });
  assert.match(single, /已检测到本机 Codex 授权.*aria-label="重新检测"/);
  assert.match(single, /使用已有授权/);
  assert.match(single, /单独授权 Keyline/);
  assert.doesNotMatch(single, /<select|disabled/);
  const multiple = render({ sources });
  assert.match(multiple, /<select.*studio.*personal.*<\/select>/);
  assert.match(multiple, /disabled="">使用已有授权/);
});

test("standalone connector tile and dialog identify the service without listing suite skills or private URL parameters", async () => {
  const { StandaloneAccountModal, StandaloneAccountItem } = await loadComponents("../settings/StandaloneAccounts.tsx");
  const account = { id: "media", title: "Cloud OAuth", mcpUrl: "https://media.example.test/mcp?param=private-value" };
  const plugin = { slug: "media", name: "Media", accounts: [account], skillChoices: [{ title: "Storyboard" }] };
  for (const connected of [false, true]) {
    const item = { plugin, account, identity: { connected } };
    const tile = renderToStaticMarkup(React.createElement(StandaloneAccountItem, { item, onOpen: assert.fail }));
    const modal = renderToStaticMarkup(React.createElement(StandaloneAccountModal, { item, onClose: assert.fail }));
    assert.match(tile, connected ? /已连接/ : /MCP 连接器.*media\.example\.test/);
    assert.match(modal, connected ? /配置 Media/ : /接入 Media/);
    assert.match(modal, /media\.example\.test/);
    assert.doesNotMatch(tile + modal, /配套技能|Storyboard|private-value|Cloud OAuth/);
  }
});

test("MCP setup shows account identity and source without exposing a tool or skill catalog", async () => {
  const { McpAccountControls } = await loadComponents("./McpAccountControls.tsx");
  const account = { id: "media", mcpDiscovery: true, mcpUrl: "https://media.example.test/mcp?param=private-value" };
  const plugin = {
    slug: "media-demo", name: "Media",
    skillChoices: [{id: "story", title: "Storyboard", summary: "Prepare a scene list"}],
    actions: [
      { id: "get", title: "list_media", account: "media", risk: "read" },
      { id: "other", title: "other_account_tool", account: "unrelated", risk: "write" },
    ],
  };
  const render = identity => renderToStaticMarkup(React.createElement(McpAccountControls, {
    plugin, account, identity, run: assert.fail, auth: assert.fail,
  }));
  const linked = render({ connected: true, accountLabel: "Taylor", source: "codex", sourceName: "local-demo" });
  assert.match(linked, /已连接 · Taylor/);
  assert.match(linked, /Codex \/ local-demo/);
  assert.match(linked, /外部平台连接/);
  const setup = render({ connected: false });
  assert.doesNotMatch(setup, /外部平台连接/);
  assert.match(linked, /解除关联.*切换账号.*测试连接/);
  assert.doesNotMatch(linked, /private-value|正在检测/);
  const native = render({ connected: true, source: "keyline", title: "OAuth placeholder" });
  for (const html of [setup, linked, native]) {
    assert.doesNotMatch(html, /可用工具|list_media|other_account_tool|已识别|配套技能|Storyboard|Prepare a scene list/);
  }
  assert.match(native, /Keyline 独立授权/);
  assert.doesNotMatch(native, /Codex|OAuth placeholder/);
  const stale = render({ connected: false, reauthorize: true, source: "codex" });
  assert.match(stale, /解除关联/);
  assert.match(stale, /连接待验证.*测试连接/);
  assert.doesNotMatch(stale, /正在检测|在浏览器中授权/);
  const pending = render({ pending: true });
  assert.match(pending, /等待浏览器授权/);
  assert.doesNotMatch(pending, /正在检测|<button/);
});

test("MCP local account RPC sends only the registration name for reuse and preserves independent OAuth", async () => {
  const { capabilities } = await loadComponents("./capability-rpc.ts");
  const windowBefore = globalThis.window;
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke(cmd, { method, args }) {
    assert.equal(cmd, "agent_workspace_rpc");
    assert.equal(method, "plugin_capability_auth");
    calls.push(args);
  } } };
  try {
    await capabilities.detectMcp("demo", "media");
    await capabilities.reuseMcp("demo", "media", "studio");
    await capabilities.testMcp("demo", "media");
    await capabilities.auth("demo", "media");
    await capabilities.auth("demo", "media", true);
    const base = { slug: "demo", account: "media" };
    assert.deepEqual(calls, [
      { ...base, operation: "detect" }, { ...base, operation: "reuse", server: "studio" }, { ...base, operation: "test" },
      { ...base, disconnect: false }, { ...base, disconnect: true },
    ]);
  } finally {
    if (windowBefore === undefined) delete globalThis.window;
    else globalThis.window = windowBefore;
  }
});

test("MCP settings keep old hosts on browser OAuth and preserve subscription controls", async () => {
  const { ConnectionAccountControls } = await loadComponents("./CapabilityPanel.tsx");
  const render = source => {
    const plugin = {
      name: "Media", slug: "media", version: "1.0",
      accounts: [{ id: "cloud", title: "Cloud OAuth", mcpUrl: "https://example.org/mcp", mcpDiscovery: true }],
      identities: [{ account: "cloud", endpointId: "mcp:offline", connected: false, source }],
      resources: [{ id: "changes", account: "cloud" }],
      eventSources: [{ id: "push", title: "Updates", resource: "changes", delivery: ["webhook"] }],
      actions: [],
    };
    return renderToStaticMarkup(React.createElement(ConnectionAccountControls, {
      state: { snapshot: { plugins: [plugin] }, run: assert.fail }, target: { slug: "media", accountId: "cloud" },
    }));
  };
  assert.match(render("keyline"), /正在检测本机授权.*Updates/);
  assert.match(render(undefined), /授权 · Cloud OAuth.*Updates/);
  assert.doesNotMatch(render(undefined), /正在检测本机授权/);
});

test("partner platforms keep one Feishu entry and retain chat-only and action-only entries", () => {
  const capability = (slug, connectorId) => ({
    slug,
    accounts: [connectorId ? { connectorId } : { mcpUrl: "https://mcp.example.invalid" }],
    identities: [],
  });
  const list = partnerPlatformRows(
    [{ platform: "feishu" }, { platform: "ext:agent-wechat" }],
    [
      { platform: "feishu", pluginSlug: "keyline-provider-feishu" },
      { platform: "github", pluginSlug: "keyline-provider-github" },
    ],
    [{ endpoint: { platform: "feishu" } }, { endpoint: { platform: "ext:disabled" } }],
    [
      capability("builtin-feishu", "feishu"),
      capability("keyline-provider-github", "github"),
      capability("keyline-connector-notion"),
    ],
  );
  assert.deepEqual(list.map(row => [row.key, row.channel?.platform, row.access?.slug, row.bindings.length]), [
    ["platform:feishu", "feishu", "builtin-feishu", 1],
    ["platform:ext:agent-wechat", "ext:agent-wechat", undefined, 0],
    ["platform:ext:disabled", undefined, undefined, 1],
    ["platform:github", undefined, "keyline-provider-github", 0],
    ["plugin:keyline-connector-notion", undefined, "keyline-connector-notion", 0],
  ]);
});

test("partner action access starts with a compact grant and keeps skills and subscriptions on separate tabs", async () => {
  const { PartnerPlatformAccess } = await loadComponents("./CapabilityPanel.tsx");
  const plugin = {
    slug: "example", version: "1.0.0", name: "Example",
    accounts: [{ id: "account", connectorId: "demo" }],
    identities: [{ account: "account", endpointId: "identity", title: "Example Work", connected: true }],
    actions: [{
      id: "item.read", title: "Read item", account: "account", expose: ["agent"], risk: "read",
      resourceKey: "repo", inputSchema: { properties: { repo: { title: "Repository" } } },
    }],
    resources: [{ id: "item", account: "account" }],
    eventSources: [{ id: "item-change", resource: "item", actionId: "item.read", title: "Item changes" }],
    skillChoices: [{ id: "review", title: "Review item", enabled: true }],
  };
  const state = {
    busy: false,
    snapshot: { grants: [], receipts: [], localChannels: [{ id: "channel", title: "Direct" }] },
    run: assert.fail, load: assert.fail, dismissError: assert.fail,
  };
  const html = renderToStaticMarkup(React.createElement(PartnerPlatformAccess, {
    agentId: "partner", agentName: "Demo", plugin, state,
  }));
  assert.match(html, /aria-pressed="true">操作授权/);
  assert.match(html, /aria-pressed="false">配套技能/);
  assert.match(html, /aria-pressed="false">变更订阅/);
  assert.match(html, /<div hidden=""><div class="kl-cap-skill-settings"/);
  assert.match(html, /class="keyline-capsule-select kl-cap-action-select" data-variant="compact"/);
  assert.match(html, /class="keyline-capsule-select-label">Read item · 读取<\/span>/);
  assert.match(html, /<select aria-label="授权操作"[^>]*><option value="item.read" selected="">Read item · 读取<\/option>/);
  assert.match(html, /填写资源范围/);
  assert.match(html, /<button[^>]*kl-cap-primary[^>]*disabled="">授权此操作/);
  assert.doesNotMatch(html, /<summary|启用自动读取/);
});
