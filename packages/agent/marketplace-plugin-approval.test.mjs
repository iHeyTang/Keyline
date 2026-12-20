import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { createZipArchive } from "./ktool-zip.ts";
import { AgentStore } from "./store.ts";
import { KPACK_FORMAT_V1 } from "./template-pack.ts";

function plugin(slug, version, entry = "export default {};") {
  const manifest = {
    schemaVersion: 2, kind: "plugin", slug, name: slug, version, category: "tools", tagline: "Test connector",
    runtime: {
      mode: "daemon", transport: "stdio", entry: "index.mjs",
      permissions: version.startsWith("2.") ? ["net:all", "fs:data"] : ["net:all"],
    },
    contributes: {
      accounts: [{ id: "work", title: "Work", connectorId: "default" }],
      connectors: [{ role: "account_bridge", capabilities: { ingestion: ["pull_poll"] } }],
      resources: [{ id: "item", account: "work", title: "Item" }],
      actions: [{
        id: "lookup", title: "Lookup", account: "work", resource: "item", risk: "read",
        handler: "connector.lookup", inputSchema: { type: "object", properties: {} }, expose: ["agent"],
      }],
    },
  };
  return createZipArchive([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "index.mjs", data: Buffer.from(entry) },
  ]);
}

async function setup(t, ...slugs) {
  const dir = mkdtempSync(join(tmpdir(), "kl-market-approval-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  engine.marketplaceClient.recordCloudInstall = async () => {};
  const importLocal = (slug, version) => engine.handle("plugin_import", {
    archiveBase64: plugin(slug, version).toString("base64"), enable: false,
  });
  for (const slug of slugs) await importLocal(slug, "1.0.0");
  return {
    importLocal,
    inspect: async archiveBase64 => (await engine.handle("marketplace_inspect_template", { archiveBase64 })).preview,
    install: args => engine.handle("marketplace_install_remix", { source: "cloud", conflictMode: "overwrite", ...args }),
    versions: async () => (await engine.handle("plugins_list", {})).map(p => p.manifest.version).sort(),
  };
}

test("a standalone plugin upgrade requires explicit consent bound to the previewed package and installed version", async t => {
  const slug = "sample-mail";
  const { importLocal, inspect, install, versions } = await setup(t, slug);
  const archiveBase64 = plugin(slug, "2.0.0").toString("base64");
  const preview = await inspect(archiveBase64);
  const review = preview.pluginPreviews[slug];
  assert.deepEqual(review.addedPermissions, ["fs:data"]);
  const request = { archiveBase64, slug, reviewedArchiveSha256: preview.sha256 };
  const approved = { ...request, approvedPluginChanges: { [slug]: review.changeKey } };
  await assert.rejects(install(request), /新增权限/);
  await assert.rejects(install({ ...request, approvedPluginChanges: { [slug]: true } }), /新增权限/);
  await assert.rejects(install({ ...approved, archiveBase64: plugin(slug, "2.0.0", "// changed").toString("base64") }), /安装包已变更/);
  assert.deepEqual(await versions(), ["1.0.0"]);
  await importLocal(slug, "1.1.0");
  await assert.rejects(install(approved), /新增权限/);
  assert.deepEqual(await versions(), ["1.1.0"]);
  const fresh = await inspect(archiveBase64);
  const result = await install({ ...request, approvedPluginChanges: { [slug]: fresh.pluginPreviews[slug].changeKey } });
  assert.equal(result.created.plugins[0].version, "2.0.0");
  assert.deepEqual(await versions(), ["2.0.0"]);
});

test("team bundles check all selected plugins before installation and exclude skipped or deselected upgrades", async t => {
  const slugs = ["sample-mail", "sample-calendar"];
  const { inspect, install, versions } = await setup(t, ...slugs);
  const plugins = slugs.map(slug => ({ slug, name: slug, archivePath: slug + ".kplugin" }));
  const manifest = {
    format: KPACK_FORMAT_V1, kind: "bundle", slug: "team-tools", title: "Team tools", version: "2.0.0",
    contents: { plugins, partners: [], skills: [], playbooks: [], tools: [], automations: [] },
  };
  const archiveBase64 = createZipArchive([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    ...plugins.map(p => ({ name: p.archivePath, data: plugin(p.slug, "2.0.0") })),
  ]).toString("base64");
  const preview = await inspect(archiveBase64);
  const request = { archiveBase64, slug: manifest.slug, spaceId: "example-team", reviewedArchiveSha256: preview.sha256 };
  const first = preview.pluginPreviews[slugs[0]].changeKey;
  const approvedPluginChanges = { [slugs[0]]: first };
  await assert.rejects(install({ ...request, approvedPluginChanges }), /sample-calendar/);
  await assert.rejects(install({ ...request, approvedPluginChanges: { ...approvedPluginChanges, [slugs[1]]: first } }), /sample-calendar/);
  const skipped = await install({ ...request, conflictMode: "skip" });
  assert.equal(skipped.created.plugins.length, 0);
  assert.deepEqual(await versions(), ["1.0.0", "1.0.0"]);
  const result = await install({ ...request, selectedPluginSlugs: [slugs[0]], approvedPluginChanges });
  assert.deepEqual(result.created.plugins.map(p => p.slug), [slugs[0]]);
  assert.deepEqual(await versions(), ["1.0.0", "2.0.0"]);
});
