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
