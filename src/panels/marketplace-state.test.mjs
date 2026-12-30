import assert from "node:assert/strict";
import test from "node:test";
import { indexResources } from "./marketplace-resources.ts";
import {
  buildLibraryViewEntries,
  filterLibraryEntries,
  resolveMarketplaceItemState,
} from "./marketplace-state.ts";

const emptyResources = {
  partners: [],
  playbooks: [],
  skills: [],
  tools: [],
  automations: [],
  plugins: [],
};

const baseCatalogPlugin = {
  id: "tpl-github",
  slug: "keyline-github",
  source: "cloud",
  kind: "plugin",
  title: "GitHub 插件",
  summary: "仓库与 PR 管理",
  category: "engineering",
  tags: [],
  icon: "",
  version: "1.4.1",
  authorName: "Keyline",
  visibility: "public",
  moderationStatus: "approved",
  featured: true,
  official: true,
  counts: { partners: 0, playbooks: 0, tools: 0, skills: 0, automations: 0, plugins: 1 },
  security: { hasMicroToolScripts: false, hasSkillScripts: false, elevatedToolPermissions: [], toolExecCommands: [] },
  packSha256: "sha-new",
  packSizeBytes: 1024,
  installCount: 10,
  remixCount: 0,
  starCount: 5,
  deepLink: "keyline://template/keyline-github",
  createdAt: 1000,
  updatedAt: 2000,
};

const baseLibraryItem = {
  id: "lib-1",
  originScope: "public",
  templateId: "tpl-github",
  slug: "keyline-github",
  kind: "plugin",
  title: "GitHub 插件",
  summary: "仓库与 PR 管理",
  icon: "",
  authorName: "Keyline",
  acquiredVersion: "1.3.0",
  acquiredAt: 1000,
  lastAcquiredAt: 2000,
  availability: "available",
  latestVersion: "1.4.1",
  latestPackSha256: "sha-new",
  compatible: true,
  liveTemplate: baseCatalogPlugin,
};

test("Card 3-state: not acquired & not installed -> get (local) / add_to_library (remote readonly)", () => {
  const index = indexResources(emptyResources, []);
  const localState = resolveMarketplaceItemState({
    catalogItem: baseCatalogPlugin,
    installedRecords: [],
    index,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(localState.ownership, "not_acquired");
  assert.equal(localState.deviceState, "not_installed");
  assert.equal(localState.primaryAction, "get");

  const remoteReadonly = resolveMarketplaceItemState({
    catalogItem: baseCatalogPlugin,
    installedRecords: [],
    index,
    deviceOnline: true,
    canInstall: false,
    cloudSignedIn: true,
  });
  assert.equal(remoteReadonly.primaryAction, "add_to_library");
});

test("Card 3-state: account acquired & device not installed -> cloud_install (App Store cloud icon)", () => {
  const index = indexResources(emptyResources, []);
  const state = resolveMarketplaceItemState({
    catalogItem: { ...baseCatalogPlugin, acquiredByMe: true },
    libraryItem: baseLibraryItem,
    installedRecords: [],
    index,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(state.ownership, "acquired");
  assert.equal(state.deviceState, "not_installed");
  assert.equal(state.primaryAction, "cloud_install");
});

test("Card 3-state: device installed -> update / enable / manage", () => {
  const pluginOlder = {
    slug: "keyline-github",
    enabled: true,
    manifest: { slug: "keyline-github", name: "GitHub", version: "1.3.0" },
  };
  const idxOlder = indexResources(
    { ...emptyResources, plugins: [{ slug: "keyline-github", name: "GitHub", enabled: true, version: "1.3.0" }] },
    [pluginOlder],
  );
  const updateState = resolveMarketplaceItemState({
    catalogItem: baseCatalogPlugin,
    libraryItem: baseLibraryItem,
    installedRecords: [],
    index: idxOlder,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(updateState.deviceState, "installed");
  assert.equal(updateState.updateState, "update_available");
  assert.equal(updateState.installedVersion, "1.3.0");
  assert.equal(updateState.latestVersion, "1.4.1");
  assert.equal(updateState.primaryAction, "update");

  const pluginDisabled = {
    slug: "keyline-github",
    enabled: false,
    manifest: { slug: "keyline-github", name: "GitHub", version: "1.4.1" },
  };
  const idxDisabled = indexResources(
    { ...emptyResources, plugins: [{ slug: "keyline-github", name: "GitHub", enabled: false, version: "1.4.1" }] },
    [pluginDisabled],
  );
  const disabledState = resolveMarketplaceItemState({
    catalogItem: baseCatalogPlugin,
    libraryItem: baseLibraryItem,
    installedRecords: [],
    index: idxDisabled,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(disabledState.updateState, "up_to_date");
  assert.equal(disabledState.enabledState, "disabled");
  assert.equal(disabledState.primaryAction, "enable");

  const pluginActive = {
    slug: "keyline-github",
    enabled: true,
    manifest: { slug: "keyline-github", name: "GitHub", version: "1.4.1" },
  };
  const idxActive = indexResources(
    { ...emptyResources, plugins: [{ slug: "keyline-github", name: "GitHub", enabled: true, version: "1.4.1" }] },
    [pluginActive],
  );
  const activeState = resolveMarketplaceItemState({
    catalogItem: baseCatalogPlugin,
    libraryItem: baseLibraryItem,
    installedRecords: [],
    index: idxActive,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(activeState.enabledState, "enabled");
  assert.equal(activeState.primaryAction, "manage");
});

test("Offline target device preserves account ownership and marks deviceState unknown_offline", () => {
  const index = indexResources(emptyResources, []);
  const state = resolveMarketplaceItemState({
    libraryItem: baseLibraryItem,
    installedRecords: [],
    index,
    deviceOnline: false,
    canInstall: false,
    cloudSignedIn: true,
  });
  assert.equal(state.ownership, "acquired");
  assert.equal(state.deviceState, "unknown_offline");
  assert.equal(state.primaryAction, "offline");
});

test("buildLibraryViewEntries merges cloud library + local file records and computes filter counts", () => {
  const index = indexResources(emptyResources, []);
  const localRec = {
    id: "rec-local",
    source: "file",
    templateSlug: "my-local-tool",
    templateTitle: "本地小工具",
    templateKind: "tool",
    version: "0.1.0",
    installedAt: 3000,
    entityIds: { partners: [], playbooks: [], tools: [], skills: [], automations: [] },
  };
  const { entries, counts } = buildLibraryViewEntries({
    libraryItems: [baseLibraryItem],
    installedRecords: [localRec],
    index,
    deviceOnline: true,
    canInstall: true,
    cloudSignedIn: true,
  });
  assert.equal(counts.all, 2);
  assert.equal(counts.not_installed, 1);
  assert.equal(counts.local, 1);
  assert.equal(counts.installed, 0);
  assert.equal(filterLibraryEntries(entries, "not_installed").length, 1);
  assert.equal(filterLibraryEntries(entries, "local").length, 1);
});
