import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tr } from "../shared/i18n.ts";

const { outputFiles } = await build({
  entryPoints: [new URL("./connector-catalog.ts", import.meta.url).pathname],
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  external: ["react", "react-dom"], define: { "import.meta.env.DEV": "false" },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const catalog = module.exports;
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
  const logos = catalog.PLATFORM_LOGOS;
  assert.equal(logos.wechat, logos["ext:agent-wechat"]);
  assert.equal(logos.wechat, logos["ext:keyline-connector-agent-wechat"]);
  for (const key of ["slack", "telegram", "email", "caldav", "linear", "reddit"]) {
    assert.ok(logos["ext:" + key]);
    assert.equal(logos["ext:" + key], logos["ext:keyline-connector-" + key]);
  }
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
