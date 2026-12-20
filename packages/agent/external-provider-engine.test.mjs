import { inspectKpackArchive } from "./template-pack.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { providerPacks } from "./connectors/provider-test-packs.mjs";
import { providers } from "./connectors/provider-runtime.ts";
import { bundledLegacyToolsets } from "./connectors/plugins/bundled-legacy-toolsets.ts";

test("six independent providers hot-load, stop, restart and uninstall via desktop RPC", async t => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-six-rpc-"));
  const events = [];
  const store = new AgentStore(dir);
  const open = () => new AgentEngine(store, async () => null, () => {}, (name, data) => events.push([name, data]));
  let engine = open();
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (method, args = {}) => engine.handle(method, args);
  const ids = ["github", "wechat", "feishu", "wecom", "dingtalk", "webhook"];
  const slug = id => "keyline-provider-" + id;
  async function check(active) {
    const expected = [...active].sort();
    const platforms = await call("connector_platforms_list");
    const ui = await call("connector_provider_ui_list");
    assert.deepEqual(platforms.map(p => p.platform).sort(), expected);
    assert.ok(platforms.every(p => !p.isBuiltin && p.providerApi === 1));
    assert.deepEqual(ui.map(p => p.platform).sort(), expected);
    for (const {platform, iconDataUrl, ui: schema} of ui) {
      assert.ok(iconDataUrl?.startsWith("data:image/"), platform);
      assert.ok(Object.keys(schema).length, platform);
      assert.equal(platforms.find(p => p.platform === platform).pluginSlug, slug(platform));
    }
    const { plugins } = await call("plugin_capability_list", {includeIcons: true});
    assert.deepEqual(plugins.map(p => p.slug).sort(), providers.flatMap(p => p.capability ? [p.capability.slug] : []).sort());
    for (const p of plugins) assert.ok(p.iconDataUrl, p.slug);
    for (const id of ["github","feishu"]) assert.equal(Boolean(bundledLegacyToolsets[id]), active.includes(id));
    assert.equal(engine.providerRuntimes.has("github"), active.includes("github"));
    const invoke = method => engine.microToolTestHostBridge({
      method, tool: { id:"probe", slug:"probe", title:"probe" },
      declaredPermissions: new Set(["keyline:connectors:read"]), params:{},
    });
    const available = (await invoke("keyline.capabilities")).methods.map(m => m.method);
    for (const id of ["feishu","github"]) {
      const method = "keyline." + id + ".status";
      assert.equal(available.includes(method), active.includes(id));
      if (active.includes(id)) assert.ok(await invoke(method));
      else await assert.rejects(invoke(method));
    }
  }
  await check([]);
  for (const [i, id] of ids.entries()) {
    const archivePath = join(providerPacks, slug(id) + ".kplugin");
    const preview = await call("plugin_inspect", {archivePath});
    assert.equal(preview.connectorProvider, 1);
    assert.equal(preview.contributionSummary.connectors, 1);
    assert.equal(inspectKpackArchive(store, readFileSync(archivePath)).manifest.compatibility.connectorProvider, 1);
    await call("plugin_import", { archivePath, enable: true });
    await check(ids.slice(0, i + 1));
  }
  for (const id of ids) {
    await call("plugin_toggle", {slug: slug(id), enabled:false});
    await check(ids.filter(i => i !== id));
    await call("plugin_toggle", {slug: slug(id), enabled:true});
    await check(ids);
  }
  await engine.close();
  assert.equal(providers.length, 0);
  engine = open();
  await check(ids);
  for (const [i,id] of ids.entries()) {
    await call("plugin_uninstall", {slug: slug(id)});
    await check(ids.slice(i + 1));
  }
  assert.ok(events.filter(([name]) => name === "plugin-capabilities-changed").length >= 24);
});
