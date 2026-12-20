import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-remote-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
  );
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cloud = engine.cloudService;
  await cloud.init();
  const serverUrl = "https://test.invalid";
  Object.assign(cloud.state, { user: { id: "alice" }, serverUrl });
  cloud.isSignedIn = () => true;
  cloud.devices = [
    { deviceId: "host", platform: "darwin", online: false },
    { deviceId: "web", platform: "ios-web", online: true },
    { deviceId: "local", platform: "win32", isCurrentDevice: true },
  ];
  cloud.serverCapabilities = new Set(["workspace_device.v1"]);
  const request = { userId: "alice", serverUrl, targetDeviceId: "host", method: "channel_workspace_bundle" };
  return { cloud, engine, store, request };
}

test("access requires a current account, explicit desktop target and a compatible server", async (t) => {
  const { cloud, engine, request, store } = await setup(t);
  const rpc = (changes) => engine.handle("cloud_remote_workspace", { ...request, ...changes });
  const calls = [];
  cloud.authenticatedJson = async (path, params) => {
    calls.push({ path, ...params });
    return { ok: true, result: { workspaceOffline: true } };
  };
  for (const change of [
    { userId: "bob" },
    { serverUrl: "https://other.invalid" },
    { method: "workspace_sync_run" },
    ...["local", "web", "unknown", ""].map((targetDeviceId) => ({ targetDeviceId })),
  ]) {
    await assert.rejects(rpc(change));
  }
  cloud.serverCapabilities = null;
  cloud.fetchServerMeta = async () => ({ ok: true });
  await assert.rejects(rpc({}), /升级云端/);
  assert.equal(calls.length, 0);
  cloud.serverCapabilities = new Set(["workspace_device.v1"]);
  assert.deepEqual(
    await rpc({
      method: "matter_instruct",
      args: {
        taskId: "t",
        instruction: "follow up",
        targetDeviceId: "another",
        executionSafetyMode: "other",
      },
    }),
    { workspaceOffline: true },
  );
  assert.deepEqual(calls[0], {
    path: "/v1/workspace/rpc",
    method: "POST",
    body: { method: "matter_instruct", args: { targetDeviceId: "host", instruction: "follow up", taskId: "t" } },
  });
  assert.equal(store.workspace.listOrganizations().length, 0);
  await assert.rejects(engine.handleInboundCloudRpc({ method: "cloud_remote_workspace", args: request }), /仅限/);
  cloud.authenticatedJson = async () => {
    cloud.state.user = { id: "bob" };
    return { ok: true, result: { host: "alice" } };
  };
  await assert.rejects(rpc({}), /账号已切换/);
});

test("a reconnect claims more than one batch without enabling recent records or accepting another target", async (t) => {
  const { cloud, engine } = await setup(t);
  assert.equal(cloud.projectionEnabled(), false);
  const target = cloud.getStatusSnapshot().deviceId;
  const jobs = Array.from({ length: 13 }, (_, i) => ({ id: i, preferredDeviceId: i === 3 ? "elsewhere" : target }));
  const received = [];
  cloud.claimWorkspaceExecutionJobs = async (limit) => jobs.splice(0, limit);
  engine.executeClaimedCloudJob = async (job) => {
    received.push(job.id);
  };
  await engine.drainCloudExecutionJobs();
  assert.deepEqual(received, [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("queued tasks retain the cloud ID and a repeated claim does not create duplicate tasks", async (t) => {
  const { cloud, engine, store } = await setup(t);
  const provider = store.workspace.upsertProvider({
    id: "rt:test-local",
    name: "Test",
    kind: "cli_process",
    available: true,
    command: "test-cli",
  });
  const { orgId, agentId } = engine.handle("first_use_begin", { runtimeProviderId: provider.id });
  const taskId = randomUUID();
  const job = {
    id: randomUUID(),
    taskId,
    preferredDeviceId: cloud.getStatusSnapshot().deviceId,
    sourceDeviceId: "other",
    kind: "matter_create",
    requestPayload: {
      orgId,
      ownerAgentId: agentId,
      text: "test",
      title: "test",
      requestId: randomUUID(),
    },
  };
  const completed = [];
  cloud.completeWorkspaceExecutionJob = async (id, receipt) => {
    completed.push(receipt);
  };
  await engine.executeClaimedCloudJob(job);
  await engine.executeClaimedCloudJob(job);
  assert.equal(completed.length, 2);
  for (const receipt of completed) {
    assert.equal(receipt.ok, true, receipt.error);
    assert.equal(receipt.result.task.id, taskId);
  }
  assert.equal(store.background.task(taskId).text, "test");
});
