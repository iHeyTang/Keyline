import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogResources, createdResources, filterCatalog, indexResources,
  recordCounts, recordResources, shareFromRecord,
} from "./marketplace-resources.ts";

const server = "https://keyline.test";
const items = {
  partners: [{ id: "partner-copy", slug: "partner", name: "Partner copy" }],
  skills: [{ id: "shared-id", name: "Skill copy" }],
  tools: [{ id: "shared-id", slug: "tool", title: "Tool" }],
  playbooks: [{ id: "shortcut", title: "Quick action" }],
  automations: [{ id: "paused", title: "Schedule", enabled: false }],
  plugins: [{ slug: "terminal", name: "Terminal", enabled: false }],
};
const plugin = { ...items.plugins[0], manifest: { version: "2" }, installedAt: 100, packageInstallId: "a" };
const index = indexResources(items, [plugin]);
const record = {
  source: "cloud", originScope: "public", originServerUrl: server + "/", installedAt: 100,
  templateSlug: "mixed", templateTitle: "Mixed", templateKind: "bundle", templateId: "published-id",
  version: "1", pluginInstallIds: { terminal: "a" },
  entityIds: {
    partners: ["partner-copy"], tools: ["shared-id"], skills: ["shared-id"], playbooks: ["shortcut"],
    automations: ["paused"], plugins: ["terminal"],
  },
};
const listing = { kind: "bundle", id: "published-id", slug: "mixed" };

test("installed resources use local IDs, including renamed copies and disabled or paused items", () => {
  const { live } = recordResources(record, index);
  assert.deepEqual(live, createdResources({ created: items }));
  assert.deepEqual(live.map(r => [r.kind, r.id]), [
    ["partner", "partner-copy"], ["playbook", "shortcut"], ["skill", "shared-id"],
    ["tool", "shared-id"], ["automation", "paused"], ["plugin", "terminal"],
  ]);
  assert.deepEqual(recordCounts(record), {
    partners: 1, tools: 1, skills: 1, playbooks: 1, automations: 1, plugins: 1,
  });
});

test("public, private team, local file and different-server receipts cannot substitute for each other", () => {
  const lookup = (change, item = listing) => catalogResources(item, [{ ...record, ...change }], index, server).live;
  assert.equal(lookup({}).length, 6);
  assert.equal(lookup({ templateId: undefined }).length, 6);
  assert.equal(lookup({ templateId: "reused-slug" }).length, 0);
  assert.equal(lookup({ source: "file" }).length, 0);
  assert.equal(lookup({ originServerUrl: "https://other.test" }).length, 0);
  const team = { originScope: "space", originSpaceId: "one" };
  assert.equal(lookup(team).length, 0);
  assert.equal(lookup(team, { ...listing, spaceId: "two" }).length, 0);
  assert.equal(lookup(team, { ...listing, spaceId: "one" }).length, 6);
});

test("a partial acquisition still manages earlier copies, but Remix only includes current surviving items", () => {
  const partial = { ...record, entityIds: { skills: ["shared-id", "deleted"] }, previousEntityIds: record.entityIds };
  const { latest, live } = recordResources(partial, index);
  assert.equal(live.length, 6);
  assert.deepEqual(latest.map(i => i.id), ["shared-id"]);
  assert.deepEqual(shareFromRecord(partial, latest), {
    agentIds: [], playbookIds: [], toolIds: [], skillIds: ["shared-id"], pluginSlugs: [], scheduleIds: [],
    remixedFrom: { slug: "mixed", title: "Mixed", version: "1", authorName: undefined },
  });
  assert.deepEqual(recordResources({ ...partial, entityIds: { tools: ["removed"] }, previousEntityIds: undefined }, index).live, []);
});

test("local plugins stay out of history and a same-slug replacement does not inherit Remix provenance", () => {
  const published = { kind: "plugin", slug: "terminal", id: "official", official: true };
  const shortcut = (overrides) => catalogResources({ ...published, ...overrides }, [], index, server);
  assert.deepEqual(shortcut({}).live, []);
  assert.equal(shortcut({}).localPlugin.id, "terminal");
  assert.equal(shortcut({ official: false }).localPlugin.id, "terminal");
  assert.equal(shortcut({ spaceId: "team" }).localPlugin, undefined);
  assert.equal(shortcut({ slug: "other", title: "Terminal" }).localPlugin, undefined);
  assert.equal(shortcut({ kind: "tool" }).localPlugin, undefined);
  const replacement = indexResources(items, [{ ...plugin, packageInstallId: "other" }]);
  assert.equal(recordResources(record, replacement).live.some(r => r.kind === "plugin"), false);
});

test("an overwritten plugin links to local settings even if the historical listing used a different slug", () => {
  const receipt = { ...record, templateKind: "plugin", entityIds: { plugins: ["terminal"] } };
  const replacement = indexResources(items, [{ ...plugin, packageInstallId: "other" }]);
  const { latest, live, localPlugin } = recordResources(receipt, replacement);
  assert.deepEqual(latest, []);
  assert.deepEqual(live, []);
  assert.equal(localPlugin.id, "terminal");
  const item = { ...listing, kind: "plugin" };
  assert.equal(catalogResources(item, [receipt], replacement, server).localPlugin.id, "terminal");
  assert.equal(catalogResources(item, [receipt], replacement, "https://other.test").localPlugin, undefined);
  assert.equal(catalogResources(item, [receipt], index, server).localPlugin, undefined);
  assert.equal(recordResources(receipt, indexResources({ ...items, plugins: [] }, [])).localPlugin, undefined);
});

test("automation discovery selects bundles with schedules on hosts returning an unfiltered page", () => {
  const rows = [{ counts: { automations: 0 } }, { counts: { automations: 1 } }, { counts: {} }];
  assert.deepEqual(filterCatalog(rows, "automation"), [rows[1]]);
  assert.equal(filterCatalog(rows, "bundle"), rows);
});
