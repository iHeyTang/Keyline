import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { characterPresets, createCharacterPetConfig } from "@mofli/grove";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { beginFirstUse, inspectFirstUseAccount } from "./first-use.ts";
import { FIRST_PARTNER_APPEARANCES, defaultFirstPartner, firstPartnerAvatar } from "./first-partner.ts";
import { keylineProvider } from "./keyline-ai.ts";

function temporaryEngine(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-welcome-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const provider = store.workspace.upsertProvider({
    id: "rt:custom-first", name: "Local", kind: "cli_process", available: true, command: "test-cli",
  });
  return { store, engine, runtimeProviderId: provider.id };
}

test("local CLI starts a private conversation without cloud or repeated inserts", t => {
  const { engine, runtimeProviderId } = temporaryEngine(t);
  assert.throws(() => engine.handle("first_use_begin", { runtimeProviderId: "missing" }));
  assert.equal(engine.handle("organizations_list", {}).length, 0);
  const started = engine.handle("first_use_begin", { runtimeProviderId });
  assert.deepEqual(engine.handle("first_use_begin", { runtimeProviderId }), started);
  const bundle = engine.handle("channel_workspace_bundle", {});
  assert.equal(bundle.organizations.length, 1);
  assert.equal(bundle.activeOrgId, started.orgId);
  assert.equal(bundle.agents.length, 1);
  assert.equal(bundle.agents[0].runtimeProviderId, runtimeProviderId);
  assert.equal(bundle.agents[0].name, "大管家");
  assert.equal(bundle.agents[0].roleTitle, undefined);
  assert.equal(bundle.agents[0].description, "帮我整理资料、安排日程，处理工作和生活中的琐事。");
  assert.equal(bundle.agents[0].isSecretary, true);
  assert.equal(bundle.channels[0].kind, "direct");
  assert.equal(bundle.channels[0].primaryAgentId, started.agentId);
});

test("a card without a title saves the user's expectations and sets a changeable Quick Dispatch default", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  const partner = { ...defaultFirstPartner("zh-CN"), name: "小满", description: "帮我准备每周的读书分享。" };
  assert.equal("roleTitle" in partner, false);
  assert.throws(() => engine.handle("first_use_begin", {
    runtimeProviderId, partner: { ...partner, description: " " },
  }), /请写下你希望伙伴帮你做的事，或选择一个预设。/);
  assert.equal(store.workspace.listOrganizations().length, 0);

  const { orgId, agentId } = engine.handle("first_use_begin", { runtimeProviderId, partner });
  const saved = store.workspace.getAgent(agentId);
  assert.equal(saved.roleTitle, undefined);
  assert.equal(saved.description, partner.description);
  assert.ok(saved.systemPrompt.includes(partner.description));
  assert.doesNotMatch(saved.systemPrompt, /AI 助手|担任|undefined/);
  assert.equal(engine.handle("quick_action_routing_get", { orgId }).routing.defaultAgentId, agentId);
  assert.equal(store.workspace.resolveQuickActionAgent("translate", { orgId }).id, agentId);

  const next = engine.handle("agent_upsert", { orgId, name: "小译", runtimeProviderId });
  assert.equal(engine.handle("quick_action_routing_get", { orgId }).resolvedDefaultAgentId, agentId);
  engine.handle("quick_action_routing_update", { orgId, defaultAgentId: next.id });
  engine.handle("first_use_begin", { orgId, runtimeProviderId, partner });
  assert.equal(engine.handle("channel_workspace_bundle", { orgId }).quickActionRouting.defaultAgentId, next.id);
  assert.equal(store.workspace.resolveQuickActionAgent("translate", { orgId }).id, next.id);
});

test("legacy cards keep an explicit title and ignore stale retries", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  const partner = {
    name: " 小芽 ", roleTitle: " 阅读助手 ", description: " 整理读书笔记，标出原文出处。 ", appearanceId: "sprout",
  };
  const started = engine.handle("first_use_begin", { runtimeProviderId, partner });
  const saved = store.workspace.getAgent(started.agentId);
  assert.equal(saved.name, "小芽");
  assert.equal(saved.roleTitle, "阅读助手");
  assert.equal(saved.description, "整理读书笔记，标出原文出处。");
  assert.ok(saved.systemPrompt.includes(saved.roleTitle));
  assert.ok(saved.systemPrompt.includes(saved.description));
  assert.deepEqual(saved.avatar, firstPartnerAvatar(partner.appearanceId));
  assert.equal(saved.runtimeProviderId, runtimeProviderId);
  assert.equal(saved.isSecretary, true);
  const retry = engine.handle("first_use_begin", { runtimeProviderId, partner: defaultFirstPartner("en-US") });
  assert.deepEqual(retry, started);
  assert.deepEqual(store.workspace.listAgents(false, started.orgId), [saved]);
  const { channels } = engine.handle("channel_workspace_bundle", {});
  assert.ok(channels.some(c => c.kind === "direct" && c.primaryAgentId === saved.id && c.title === saved.name));
});

test("first use offers only the six selected gallery presets and defaults to Cat Mochi", () => {
  assert.deepEqual(FIRST_PARTNER_APPEARANCES.map(({ id, zh }) => [id, zh]), [
    ["cat-mochi", "猫咪团子"], ["plush-star", "毛绒星星"], ["dapper-cat", "绅士猫"],
    ["wizard", "魔法师"], ["imp", "小恶魔"], ["cherub", "小天使"],
  ]);
  assert.equal(defaultFirstPartner("zh-CN").appearanceId, "cat-mochi");
  assert.equal(defaultFirstPartner("en-US").appearanceId, "cat-mochi");
});

test("older first-use cards retain their original avatars when submitted or reopened", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  for (const [appearanceId, color] of [
    ["gentleman", "#8b5cf6"], ["sprout", "#2fbfa0"], ["puppy", "#f08a24"], ["dj", "#3b93f0"], ["bunny", "#e152b0"],
  ]) {
    const orgId = store.workspace.upsertOrganization({ name: appearanceId }).id;
    const partner = { ...defaultFirstPartner("zh-CN"), appearanceId };
    const { agentId } = engine.handle("first_use_begin", { orgId, runtimeProviderId, partner });
    const saved = store.workspace.getAgent(agentId);
    assert.equal(saved.avatar.color, color);
    engine.handle("first_use_begin", { orgId, runtimeProviderId, partner: defaultFirstPartner("zh-CN") });
    assert.deepEqual(store.workspace.getAgent(agentId), saved);
  }
});

test("incomplete, unknown and oversized cards never create an empty workspace", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  const card = defaultFirstPartner("zh-CN");
  const invalid = [null, {}, { ...card, appearanceId: "unknown" }, { ...card, name: "名".repeat(41) }];
  for (const [key, limit] of [["name", 120], ["roleTitle", 80], ["description", 1024]]) {
    if (key !== "roleTitle") invalid.push({ ...card, [key]: undefined });
    for (const value of ["  ", null, 42, "a".repeat(limit + 1)]) invalid.push({ ...card, [key]: value });
  }
  for (const partner of invalid) {
    assert.throws(() => engine.handle("first_use_begin", { runtimeProviderId, partner }), /请填写|请写下|请选择|过长/);
    assert.equal(store.workspace.listOrganizations().length, 0);
  }
  const partner = { ...card, name: "名".repeat(40), roleTitle: "a".repeat(80), description: "b".repeat(1024) };
  const { agentId } = engine.handle("first_use_begin", { runtimeProviderId, partner });
  assert.equal(store.workspace.getAgent(agentId).name, partner.name);
});

test("Keyline AI rechecks sign-in and saves each previewed appearance in an empty workspace", t => {
  const { store } = temporaryEngine(t);
  const runtimeProviderId = store.workspace.upsertProvider(keylineProvider(true)).id;
  const card = defaultFirstPartner("en-US");
  assert.equal("roleTitle" in card, false);
  assert.equal(card.description, "Help me organize information, plan my day and handle everyday tasks.");
  const cloud = { getStatusSnapshot: () => ({ signedIn: false }) };
  assert.throws(() => beginFirstUse(store, { runtimeProviderId, partner: card }, cloud), /请先登录/);
  assert.equal(store.workspace.listOrganizations().length, 0);
  cloud.getStatusSnapshot = () => ({ signedIn: true });
  for (const { id } of FIRST_PARTNER_APPEARANCES) {
    const preset = characterPresets.find(item => item.id === id);
    assert.ok(preset);
    const galleryConfig = createCharacterPetConfig(preset);
    const preview = firstPartnerAvatar(id);
    assert.deepEqual(preview.mofli, galleryConfig);
    assert.equal(preview.color, galleryConfig.skin.colors.body);
    const orgId = store.workspace.upsertOrganization({ name: id }).id;
    const partner = { ...card, appearanceId: id };
    const { agentId } = beginFirstUse(store, { runtimeProviderId, orgId, locale: "en-US", partner }, cloud);
    const saved = store.workspace.getAgent(agentId);
    assert.equal(saved.runtimeProviderId, runtimeProviderId);
    assert.equal(saved.roleTitle, undefined);
    assert.ok(saved.systemPrompt.includes(card.description));
    assert.doesNotMatch(saved.systemPrompt, /AI assistant|undefined/);
    assert.deepEqual(saved.avatar, preview);
  }
});

test("the chosen legacy workspace keeps its identity and existing partner settings", t => {
  const { engine, runtimeProviderId } = temporaryEngine(t);
  const legacy = engine.handle("organization_upsert", { name: "Home" });
  const other = engine.handle("organization_upsert", { name: "Work" });
  const first = engine.handle("first_use_begin", { runtimeProviderId, orgId: legacy.id, locale: "en-US" });
  assert.equal(first.orgId, legacy.id);
  const bundle = engine.handle("channel_workspace_bundle", { orgId: legacy.id });
  assert.equal(bundle.agents[0].name, "Steward");
  assert.equal(bundle.organizations.length, 2);
  const existing = engine.handle("agent_upsert", { name: "Custom partner", orgId: other.id });
  const second = engine.handle("first_use_begin", { orgId: other.id, runtimeProviderId });
  assert.equal(second.agentId, existing.id);
  assert.deepEqual(engine.handle("channel_workspace_bundle", { orgId: other.id }).agents, [existing]);
});

test("an existing team never becomes the default personal workspace", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  const team = engine.handle("organization_upsert", { name: "Team" });
  store.workspace.setOrganizationCloudSpaceBinding(team.id, {
    cloudSpaceId: "spc_test", cloudServerUrl: "https://test.invalid", role: "member", memberCount: 2,
  });
  const started = engine.handle("first_use_begin", { runtimeProviderId });
  assert.notEqual(started.orgId, team.id);
  assert.equal(store.workspace.listAgents(false, team.id).length, 0);
});

test("opening another computer never materializes a local partner or organization", t => {
  const { store, engine, runtimeProviderId } = temporaryEngine(t);
  for (const deviceId of ["other", "current"]) {
    assert.throws(() => engine.handle("first_use_begin", { deviceId, runtimeProviderId }), /我的设备/);
  }
  assert.equal(store.workspace.listOrganizations().length, 0);
});

test("account checks only discover devices and teams and discard stale responses", async () => {
  const status = { signedIn: true, serverUrl: "https://test.invalid", deviceId: "new", user: { id: "alice", displayName: "Alice" } };
  let probes = 0;
  const cloud = {
    getStatusSnapshot: () => status,
    refreshDevices: async () => [{ deviceId: "other" }],
    authenticatedJson: async () => { ++probes; },
  };
  const probe = await inspectFirstUseAccount(cloud, async () => [{}]);
  assert.equal(probes, 0);
  assert.equal(probe.userId, "alice");
  assert.equal(probe.teamCount, 1);
  assert.equal(probe.devices[0].deviceId, "other");
  cloud.refreshDevices = async () => { throw new Error("offline"); };
  const partial = await inspectFirstUseAccount(cloud, async () => []);
  assert.equal(partial.devices, null);
  assert.equal(partial.teamCount, 0);
  for (const change of [{ user: { id: "bob" } }, { serverUrl: "https://other.invalid" }, { signedIn: false }]) {
    let calls = 0;
    cloud.getStatusSnapshot = () => calls++ ? { ...status, ...change } : status;
    await assert.rejects(inspectFirstUseAccount(cloud, async () => []), /账号已切换/);
  }
});

test("a first-use backup import is previewed without writes and pauses restored schedules", async t => {
  const source = temporaryEngine(t);
  const { engine } = temporaryEngine(t);
  const { orgId, agentId } = source.engine.handle("first_use_begin", { runtimeProviderId: source.runtimeProviderId });
  source.store.createSchedule({
    requestId: "test-restore", title: "Daily", text: "Plan", startsAt: Date.now() + 3600000,
    cadence: "daily", timeZone: "Asia/Shanghai", targetAgentId: agentId, orgId,
  });
  const { base64 } = await source.engine.handle("workspace_backup_export_v2", {});
  const preview = await engine.handle("workspace_backup_inspect_v2", { base64 });
  assert.equal(preview.counts.agents, source.store.workspace.listAgents().length);
  assert.equal(preview.counts.schedules, 1);
  assert.equal(engine.handle("organizations_list", {}).length, 0);
  const restored = await engine.handle("workspace_backup_restore_v2", { base64, firstUse: true });
  assert.equal(restored.restored.agents, 1);
  assert.equal(restored.restored.schedules, 1);
  assert.equal(engine.handle("channel_workspace_bundle", {}).schedules[0]?.enabled, false);
});

test("advanced sync still works with explicit configuration and survives logout for self-hosted folders", async t => {
  const source = temporaryEngine(t);
  const { engine } = temporaryEngine(t);
  const folder = mkdtempSync(join(tmpdir(), "keyline-welcome-sync-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const rpc = async (method, args = {}) => engine.handle(method, args);
  assert.equal((await rpc("workspace_sync_config_get")).provider, "none");
  source.engine.handle("first_use_begin", { runtimeProviderId: source.runtimeProviderId });
  await source.engine.handle("workspace_sync_config_update", {
    config: { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: folder, autoSyncEnabled: false },
  });
  const pushed = await source.engine.handle("workspace_sync_run", { action: "push" });
  assert.ok(pushed.pushed, pushed.message);
  await rpc("workspace_sync_config_update", { config: {
    provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: folder, autoSyncEnabled: false,
  } });
  const result = await rpc("workspace_sync_run", { action: "pull" });
  assert.ok(result.ok, result.message);
  await rpc("cloud_auth_logout");
  assert.equal((await rpc("workspace_sync_config_get")).provider, "self_hosted");
  const bundle = await rpc("channel_workspace_bundle");
  assert.deepEqual(bundle.agents.map((agent) => agent.name), ["大管家"]);
});

test("logout also disables legacy Keyline sync when initiated outside account settings", async t => {
  const { engine } = temporaryEngine(t);
  await engine.handle("workspace_sync_config_update", { config: { provider: "keyline_cloud" } });
  assert.equal((await engine.handle("workspace_sync_config_get", {})).provider, "keyline_cloud");
  await engine.handle("cloud_auth_logout", {});
  assert.equal((await engine.handle("workspace_sync_config_get", {})).provider, "none");
});

test("first-use location checks before saving and only the confirmed partner receives the WorkBuddy model", async t => {
  const { engine, store } = temporaryEngine(t);
  const locate = command => engine.handle("runtime_setup_path", { preset: "codebuddy", command });
  await assert.rejects(locate("not-a-file"));
  await assert.rejects(locate(join(tmpdir(), "keyline-missing-cli")));
  assert.ok(!store.workspace.findProvider("rt:codebuddy"));
  const provider = await locate(process.execPath);
  assert.equal(provider.available, true);
  assert.equal(provider.config.manualCommand, true);
  await assert.rejects(locate(join(tmpdir(), "keyline-missing-cli")));
  assert.equal(store.workspace.getProvider(provider.id).command, process.execPath);
  assert.throws(() => engine.handle("runtime_install_start", { preset: "codebuddy", installOnly: true }), /已安装/);
  const begin = model => engine.handle("first_use_begin", { runtimeProviderId: provider.id, model });
  assert.throws(() => begin("bad\nmodel"), /模型/);
  assert.equal(store.workspace.listOrganizations().length, 0);
  const { agentId } = begin("fast-model");
  assert.equal(store.workspace.getAgent(agentId).runtimeOverride.model, "fast-model");
  assert.equal(store.workspace.getProvider(provider.id).config.model, undefined);
  begin("deep-model");
  assert.equal(store.workspace.getAgent(agentId).runtimeOverride.model, "fast-model");
});
