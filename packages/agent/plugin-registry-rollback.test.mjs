import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";

const slug = "rollback-test";
const skill = "skills/find-ticket/SKILL.md";
const connector = { role: "account_bridge", capabilities: { ingestion: ["pull_poll"] } };
const manifest = {
  schemaVersion: 3, kind: "plugin", slug, name: "Test", version: "2.0.0", author: "Test", tagline: "Search",
  runtime: { mode: "daemon", transport: "stdio", entry: "index.mjs", permissions: ["net:all"] },
  contributes: {
    connectors: [connector],
    accounts: [{ id: "account", title: "Test", connectorId: "default" }],
    resources: [{ id: "ticket", account: "account", title: "Ticket",
      view: { id: "board", title: "Tickets", section: "Queue", actions: ["read"], panelEntry: "board.html" } }],
    actions: [{ id: "read", title: "Read", handler: "connector.read", risk: "read", account: "account",
      resource: "ticket", resourceKey: "id", expose: ["agent", "panel"],
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
    skills: [{ id: "find-ticket", title: "Find a ticket", path: skill }],
  },
};

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-registry-rollback-"));
  const source = join(dataDir, "source");
  const registryFile = join(dataDir, "plugins", "registry.json");
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(source, "skills/find-ticket"), { recursive: true });
  writeFileSync(join(source, "index.mjs"), "// sample");
  writeFileSync(join(source, skill), "---\nname: find-ticket\ndescription: Find tickets.\n---\n\nRead a ticket.\n");
  writeFileSync(join(source, "board.html"), "<p>Queue</p>");
  const pack = (spec = manifest, signingKey) => {
    writeFileSync(join(source, "manifest.json"), JSON.stringify(spec));
    return { archiveBuffer: packKeylinePluginDir(source, { signingKey }).archive };
  };
  const open = () => {
    const registry = new KeylinePluginRegistry({ dataDir });
    t.after(() => registry.stopAll());
    registry.loadInstalledPlugins();
    return registry;
  };
  function legacyWrite(patch = {}) {
    // A v1 host rewrites every entry using only the fields it understands.
    const doc = JSON.parse(readFileSync(registryFile, "utf8"));
    for (const [id, entry] of Object.entries(doc.plugins)) {
      const { enabled, installedAt, updatedAt, checksumVerified, fileCount, totalBytes } = entry;
      doc.plugins[id] = { slug: id, enabled, installedAt, updatedAt, checksumVerified, fileCount, totalBytes, ...patch };
    }
    writeFileSync(registryFile, JSON.stringify(doc));
  }
  return { open, pack, source, legacyWrite, registryFile, metadata: join(dataDir, "plugins", ".registry-metadata.json") };
}

test("installed capability icons track the package across same-version replacement and disable", async t => {
  const { open, pack, source } = fixture(t);
  const registry = open();
  for (const fill of ["red", "blue"]) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><circle r="1" fill="${fill}" /></svg>`;
    writeFileSync(join(source, "icon.svg"), svg);
    const input = pack({ ...manifest, icon: "icon.svg" });
    await registry.importPlugin(input);
    const expected = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
    assert.equal(registry.capabilityIcon(slug), expected);
    assert.equal(registry.capabilityIcon(slug), registry.getPlugin(slug).iconDataUrl);
    await registry.togglePlugin(slug, false);
    assert.equal(registry.capabilityIcon(slug), undefined);
    await registry.togglePlugin(slug, true);
  }
  await registry.importPlugin(pack());
  assert.equal(registry.capabilityIcon(slug), undefined);
});

test("rewriting a registry on a legacy host preserves the signed publisher, skill and panel after switching back", async t => {
  const { open, pack, legacyWrite } = fixture(t);
  const installed = await open().importPlugin(pack(manifest, generateKeyPairSync("ed25519").privateKey));
  for (let round = 0; round < 2; round++) {
    legacyWrite();
    const restored = open();
    assert.equal(restored.getPlugin(slug).publisherFingerprint, installed.publisherFingerprint);
    assert.equal(restored.listCapabilitySkills(slug)[0].instructions, "Read a ticket.");
    assert.equal(restored.capabilityPanel(slug, "board"), "<p>Queue</p>");
    await assert.rejects(restored.importPlugin(pack()), /未签名/);
    await restored.togglePlugin(slug, false);
    await restored.togglePlugin(slug, true);
  }
});

test("same slug and version cannot recover trust for changed files or another generation", async t => {
  const { open, pack, legacyWrite } = fixture(t);
  const installed = await open().importPlugin(pack());
  for (const field of ["installedAt", "updatedAt", "fileCount", "totalBytes", "slug"]) {
    legacyWrite({ [field]: field === "slug" ? "other" : installed[field] + 1 });
    assert.deepEqual(open().listCapabilitySkills(slug), []);
    legacyWrite({ [field]: installed[field] });
  }
  for (const name of [skill, "index.mjs", "board.html", "manifest.json"]) {
    const file = join(installed.packageDir, name);
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace(/Read|sample|Queue|2\.0\.0/, match => match === "2.0.0" ? "2.0.1" : "X".repeat(match.length)));
    const changed = open();
    assert.equal(changed.getPlugin(slug), null);
    assert.deepEqual(changed.listCapabilitySkills(slug), []);
    assert.equal(changed.capabilityPanel(slug, "board"), undefined);
    writeFileSync(file, original);
  }
  assert.equal(open().listCapabilitySkills(slug).length, 1);
});

test("a missing or corrupt host copy cannot be rebuilt from checksums in the installed package", async t => {
  const { open, pack, legacyWrite, metadata } = fixture(t);
  await open().importPlugin(pack());
  legacyWrite();
  writeFileSync(metadata, "invalid");
  assert.deepEqual(open().listCapabilitySkills(slug), []);
  rmSync(metadata);
  assert.equal(open().capabilityPanel(slug, "board"), undefined);
});

test("a v1 connector upgraded to multiple named platforms retains its original binding after a legacy write", async t => {
  const { open, pack, legacyWrite } = fixture(t);
  const host = open();
  const spec = { ...manifest, schemaVersion: 1, contributes: { connectors: [{ ...connector, id: "original" }] } };
  const first = await host.importPlugin({ ...pack(spec), enable: false });
  spec.contributes.connectors.unshift({ ...connector, id: "extra" });
  const updated = await host.importPlugin({ ...pack(spec), enable: false });
  assert.equal(updated.connectorPlatforms[1], first.connectorPlatforms[0]);
  legacyWrite();
  assert.deepEqual(open().getPlugin(slug).connectorPlatforms, updated.connectorPlatforms);
});

test("existing pinned skills survive a legacy rewrite without trusting modified skills", async t => {
  for (const tamper of [false, true]) {
    const { open, pack, legacyWrite, registryFile, metadata } = fixture(t);
    const installed = await open().importPlugin(pack());
    const doc = JSON.parse(readFileSync(registryFile, "utf8"));
    delete doc.plugins[slug].installDigest;
    writeFileSync(registryFile, JSON.stringify(doc));
    rmSync(metadata);
    if (tamper) writeFileSync(join(installed.packageDir, skill), "not the imported instructions");
    assert.equal(open().listCapabilitySkills(slug).length, tamper ? 0 : 1);
    legacyWrite();
    assert.equal(open().listCapabilitySkills(slug).length, tamper ? 0 : 1);
  }
});
