import assert from "node:assert/strict";
import test from "node:test";
import { checkPluginUpdates, connectorRecovery } from "./plugin-management.ts";

const plugin = {
  slug: "mail", enabled: false, installedAt: 10,
  manifest: { version: "1.0.0", contributes: { connectors: [{ platformId: "imap" }] } },
};
const source = {
  source: "cloud", templateKind: "plugin", templateSlug: "community-mail", templateId: "public-1",
  installedAt: 20, originServerUrl: "https://cloud.test/", originScope: "public",
  version: "1.0.0", entityIds: { plugins: ["mail"] },
};
const listing = {
  source: "cloud", kind: "plugin", slug: source.templateSlug, id: source.templateId,
  version: "1.1.0", visibility: "public", moderationStatus: "approved", official: false,
};
const teamSource = {
  ...source, installedAt: 30, originScope: "space", originSpaceId: "team", templateId: "team-1", packSha256: "installed",
};
const teamUpdate = {
  kind: "plugin", spaceId: "team", templateId: "team-1", slug: source.templateSlug,
  latestVersion: "2.0.0", installedVersion: "1.0.0", installedSha256: "installed",
};

async function check({ records = [source], items = [listing], catalog, updates = [teamUpdate],
  detachedSpaceIds = [], detail, local = plugin } = {}) {
  const calls = [];
  const result = await checkPluginUpdates([local], async (method, args) => {
    calls.push(method);
    switch (method) {
      case "marketplace_installed_list": return { records };
      case "marketplace_catalog_list": return { items, serverUrl: "https://cloud.test", cloudReachable: true, ...catalog };
      case "marketplace_template_detail": return { template: detail };
      case "marketplace_check_updates": return { updates, detachedSpaceIds };
      default: throw new Error("Unexpected RPC: " + method);
    }
  });
  return { ...result, calls };
}

test("public updates follow the installed entity and template ID, without triggering an install", async () => {
  for (const official of [true, false]) {
    const result = await check({ items: [{ ...listing, official }] });
    assert.deepEqual(result.calls, ["marketplace_installed_list", "marketplace_catalog_list"]);
    assert.deepEqual(result.updates.get("mail"), { slug: "community-mail", version: "1.1.0", templateId: "public-1" });
    assert.equal(result.failed, false);
  }
});

test("a local plugin cannot inherit an unrelated same-slug update or an obsolete receipt", async () => {
  for (const records of [
    [], [{ ...source, templateId: undefined }], [{ ...source, originServerUrl: undefined }],
    [{ ...source, installedAt: 1 }], [{ ...source, version: "0.8.0" }],
    [{ ...source, entityIds: { plugins: [] } }],
    [source, { ...source, source: "file", installedAt: 30 }],
    [{ ...source, templateKind: "bundle", installedAt: 30 }, source],
  ]) {
    const result = await check({ records, items: [{ ...listing, slug: "mail", official: true }] });
    assert.deepEqual(result.calls, ["marketplace_installed_list"]);
    assert.equal(result.updates.size, 0);
  }
});

test("a same-version local replacement cannot inherit the prior installation's channel", async () => {
  const records = [{ ...source, pluginInstallIds: { mail: "cloud-copy" } }];
  const local = { ...plugin, packageInstallId: "local-copy" };
  assert.equal((await check({ records, local })).updates.size, 0);
  assert.equal((await check({ records, local: { ...local, packageInstallId: "cloud-copy" } })).updates.size, 1);
});

test("offline, foreign, unpublished, equal and older listings never offer an upgrade", async () => {
  const offline = await check({ catalog: { cloudReachable: false } });
  assert.equal(offline.failed, true);
  assert.equal(offline.updates.size, 0);
  assert.equal((await check({ catalog: { serverUrl: "https://other.test" } })).updates.size, 0);
  for (const change of [
    { id: "other" }, { slug: "mail" }, { visibility: "space" }, { moderationStatus: "pending" },
    { kind: "bundle" }, { version: "1.0.0" }, { version: "1.0.0-beta.3" },
  ]) {
    assert.equal((await check({ items: [{ ...listing, ...change }] })).updates.size, 0);
  }
});

test("public plugin updates remain discoverable beyond the first catalog page", async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...listing, id: String(i), slug: "other-" + i }));
  const result = await check({ items, detail: listing });
  assert.equal(result.calls.at(-1), "marketplace_template_detail");
  assert.equal(result.updates.get("mail").templateId, listing.id);
  assert.equal((await check({ items, detail: { ...listing, id: "other" } })).updates.size, 0);
});

test("latest team acquisition checks only that space and preserves the template ID for review", async () => {
  const records = [source, teamSource];
  const result = await check({ records });
  assert.deepEqual(result.calls, ["marketplace_installed_list", "marketplace_check_updates"]);
  assert.deepEqual(result.updates.get("mail"), { slug: "community-mail", version: "2.0.0", spaceId: "team", templateId: "team-1" });
  assert.equal((await check({ records, detachedSpaceIds: ["team"] })).updates.size, 0);
  for (const change of [
    { spaceId: "other" }, { templateId: "wrong" }, { installedVersion: "0.9.0" },
    { installedSha256: "other" }, { kind: "bundle" }, { latestVersion: "0.8.0" },
  ]) {
    assert.equal((await check({ records, updates: [{ ...teamUpdate, ...change }] })).updates.size, 0);
  }
});

test("unavailable accounts open the exact installed provider or external connector, never infer an absent plugin on lookup errors", () => {
  const multi = { ...plugin, slug: "multi", manifest: { contributes: {} }, connectorPlatforms: ["ext:multi", "ext:multi:secondary"] };
  const installed = [plugin, multi];
  assert.deepEqual(connectorRecovery("imap", installed), { kind: "installed", slug: "mail", enabled: false });
  assert.deepEqual(connectorRecovery("ext:multi:secondary", installed), { kind: "installed", slug: "multi", enabled: false });
  assert.equal(connectorRecovery("ext:missing", installed).kind, "missing");
  assert.equal(connectorRecovery("imap", undefined).kind, "unknown");
});
