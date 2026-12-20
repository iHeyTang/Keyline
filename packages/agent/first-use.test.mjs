import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { inspectFirstUseAccount } from "./first-use.ts";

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
  assert.equal(bundle.agents[0].name, "我的搭档");
  assert.equal(bundle.agents[0].isSecretary, true);
  assert.equal(bundle.channels[0].kind, "direct");
  assert.equal(bundle.channels[0].primaryAgentId, started.agentId);
});

test("the chosen legacy workspace keeps its identity and existing partner settings", t => {
  const { engine, runtimeProviderId } = temporaryEngine(t);
  const legacy = engine.handle("organization_upsert", { name: "Home" });
  const other = engine.handle("organization_upsert", { name: "Work" });
  const first = engine.handle("first_use_begin", { runtimeProviderId, orgId: legacy.id, locale: "en-US" });
  assert.equal(first.orgId, legacy.id);
  const bundle = engine.handle("channel_workspace_bundle", { orgId: legacy.id });
  assert.equal(bundle.agents[0].name, "My partner");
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
  assert.deepEqual(bundle.agents.map((agent) => agent.name), ["我的搭档"]);
});

test("logout also disables legacy Keyline sync when initiated outside account settings", async t => {
  const { engine } = temporaryEngine(t);
  await engine.handle("workspace_sync_config_update", { config: { provider: "keyline_cloud" } });
  assert.equal((await engine.handle("workspace_sync_config_get", {})).provider, "keyline_cloud");
  await engine.handle("cloud_auth_logout", {});
  assert.equal((await engine.handle("workspace_sync_config_get", {})).provider, "none");
});
