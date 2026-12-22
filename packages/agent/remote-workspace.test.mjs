import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

async function setup(t, emit) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-remote-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
    emit,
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

test("the remote workspace reads and edits the selected engine without populating the local store", async (t) => {
  const { cloud, engine, request, store } = await setup(t);
  const host = await setup(t);
  cloud.devices[0].online = true;
  cloud.authenticatedJson = async (path, { body }) => {
    assert.equal(path, "/v1/workspace/rpc");
    const { targetDeviceId, ...args } = body.args;
    assert.equal(targetDeviceId, "host");
    return { ok: true, result: await host.engine.handleInboundCloudRpc({ method: body.method, args }) };
  };
  const rpc = (method, args) => engine.handle("cloud_remote_workspace", { ...request, method, args });
  const org = await rpc("organization_upsert", { name: "Studio", activate: true, targetDeviceId: "local" });
  const agent = await rpc("agent_upsert", { orgId: org.id, name: "Remote partner" });
  const project = await rpc("project_upsert", { orgId: org.id, name: "Reports", defaultAgentId: agent.id });
  const bundle = await rpc("channel_workspace_bundle", { orgId: org.id, conversationPage: true });
  assert.equal(bundle.activeOrgId, org.id);
  assert.ok(bundle.agents.some(({ id }) => id === agent.id));
  assert.ok(bundle.projects.some(({ id }) => id === project.id));
  const doc = await rpc("doc_upsert", { orgId: org.id, docKey: "notes", content: "Remote notes" });
  assert.equal((await rpc("doc_get", { id: doc.id })).content, "Remote notes");
  assert.equal(host.store.workspace.getDocument(doc.id).content, "Remote notes");
  assert.equal(store.workspace.findDocument(doc.id), undefined);
  assert.equal(store.workspace.listOrganizations().length, 0);
  assert.equal(cloud.projectionEnabled(), false);
});

test("device-scoped reads preserve pages, structured fields and approval choices", async (t) => {
  const { cloud, engine, request } = await setup(t);
  cloud.devices[0].online = true;
  cloud.authenticatedJson = async (_path, { body }) => ({ ok: true, result: body.args });
  const rpc = (method, args) => engine.handle("cloud_remote_workspace", { ...request, method, args });
  for (const [method, args] of [
    ["channel_workspace_bundle", { orgId: "org", channelId: "c", includeSnapshot: false, conversationPage: true }],
    ["snapshot", { channelId: "c", beforeRunId: "r", conversationPage: true }],
    ["matter_xray", { taskId: "task", threadPage: { before: "r" } }],
    ["matter_usage", { taskId: "task" }],
    ["run_trace", { channelId: "c", runId: "r" }],
    ["artifact_read", { id: "a", offset: 0, length: 512 }],
    ["staged_actions_list", { orgId: "org", status: "pending" }],
    ["matter_create", { requestId: "req", title: "Title", autoTitle: false, ownerAgentId: "a", projectId: "p", text: "task" }],
    ["matter_instruct", { taskId: "t", threadPage: {}, deliveryMode: "queue", instruction: "more", executionSafetyMode: null }],
    ["approval_resolve", { approvalId: "ap", status: "approved", chosenOptionId: "once", rememberPreference: false }],
    ["cloud_approval_resolve", { approvalId: "ap", status: "rejected" }],
  ]) {
    assert.deepEqual(await rpc(method, {
      ...args, targetDeviceId: "another", userId: "bob", serverUrl: "https://other.invalid",
    }), { ...args, targetDeviceId: "host" });
  }
});

test("remote submissions stage only user-provided bytes, bind uploads to the selected computer and retain request IDs", async (t) => {
  const { cloud, engine, request } = await setup(t);
  cloud.devices[0].online = true;
  const rpc = (attachments) => engine.handle("cloud_remote_workspace", {
    ...request, method: "send", args: {
      channelId: "channel", requestId: "retry", text: "see attached", mentions: ["writer"], executionSafetyMode: "readonly",
      attachments, connection: { apiKey: "ignored" },
    },
  });
  const calls = [];
  cloud.authenticatedJson = async (_path, { body }) => {
    calls.push(body);
    return { ok: true, result: body.args };
  };
  const large = Buffer.alloc(80_000, 7);
  const upload = { name: "data.csv", mimeType: "text/csv", base64: large.toString("base64") };
  let uploads = 0;
  cloud.uploadRelayAttachment = async (data) => {
    uploads++;
    assert.deepEqual(data, { targetDeviceId: "host", filename: upload.name, mimeType: upload.mimeType, data: large });
    return { attachmentId: "file-1" };
  };
  for (const invalid of [{ stagedPath: "/local" }, { contextId: "local" }, { name: "a", base64: "bad" }]) {
    await assert.rejects(rpc([upload, invalid]));
  }
  assert.equal(uploads, 0);
  assert.equal(calls.length, 0);
  const result = await rpc([
    { artifactId: "report", stagedPath: "/ignored" }, { name: "message.txt", mime: "text/plain", base64: "YWJj" }, upload,
  ]);
  assert.deepEqual(result, {
    targetDeviceId: "host", channelId: "channel", requestId: "retry", text: "see attached",
    mentions: ["writer"], executionSafetyMode: "readonly",
    attachments: [
      { artifactId: "report" }, { name: "message.txt", mimeType: "text/plain", base64: "YWJj" },
      { name: upload.name, mimeType: upload.mimeType, cloudAttachmentId: "file-1" },
    ],
  });
  assert.equal(uploads, 1);
  cloud.uploadRelayAttachment = async () => {
    cloud.devices = [];
    return { attachmentId: "file-2" };
  };
  await assert.rejects(rpc([upload]), /刷新设备列表/);
  assert.equal(calls.length, 1);
});

test("desktop-only commands, expired access and account changes during authentication never reach the target", async (t) => {
  const { cloud, engine, request } = await setup(t);
  const rpc = (method) => engine.handle("cloud_remote_workspace", { ...request, method });
  let requests = 0;
  cloud.rawJson = async () => {
    requests++;
    return { ok: true, result: {} };
  };
  cloud.getValidAccessToken = async () => {
    cloud.state.user = { id: "bob" };
    return "changed";
  };
  for (const method of [
    "cloud_remote_workspace", "cloud_remote_watch", "cloud_workstation_dispatch", "cloud_auth_logout", "cloud_server_url_set", "cloud_device_kick",
    "workspace_backup_restore", "workspace_sync_run", "plugin_rpc", "secret_approval_submit", "tool_secret_set",
    "runtime_login_start", "first_use_begin", "work_history_read", "update_apply_now", "future_unreviewed_command",
  ]) {
    await assert.rejects(rpc(method), /无法远程/);
  }
  cloud.personalCloudEnabled = false;
  await assert.rejects(rpc("snapshot"), /个人云服务/);
  cloud.personalCloudEnabled = true;
  await assert.rejects(rpc("snapshot"), /账号已切换/);
  assert.equal(requests, 0);
});

test("remote sends reject missing receipts and do not retry after device routing support is lost", async (t) => {
  const { cloud, engine, request } = await setup(t);
  const send = () => engine.handle("cloud_remote_workspace", {
    ...request, method: "send", args: { requestId: "one", channelId: "c", text: "hello" },
  });
  cloud.getValidAccessToken = async () => "stub";
  cloud.rawJson = async () => ({ ok: true });
  await assert.rejects(send(), /未收到发送确认/);

  let attempts = 0;
  cloud.rawJson = async () => {
    attempts++;
    throw Object.assign(new Error("expired"), { statusCode: 401 });
  };
  cloud.refreshTokens = async () => {
    cloud.serverCapabilities = new Set();
    return { accessToken: "new" };
  };
  await assert.rejects(send(), /升级云端/);
  assert.equal(attempts, 1);
});

async function setupWatch(t) {
  const events = [];
  const frames = [];
  const { cloud, engine, request } = await setup(t, (name, payload) => events.push({ name, payload }));
  const { userId, serverUrl, targetDeviceId } = request;
  const args = { userId, serverUrl, targetDeviceId, enabled: true, watchId: "frame-a" };
  cloud.devices[0].online = true;
  cloud.devices.push({ deviceId: "other", platform: "win32", online: true });
  cloud.ws = { readyState: 1, send: raw => frames.push(JSON.parse(raw)), close() {} };
  cloud.claimWorkspaceExecutionJobs = async () => [];
  cloud.authenticatedJson = async () => ({ ok: true, result: { workspaceOffline: false } });
  await engine.handle("cloud_remote_workspace", request);
  const watch = changes => engine.handle("cloud_remote_watch", { ...args, ...changes });
  const receive = msg => cloud.handleWsMessage(JSON.stringify(msg));
  return { cloud, engine, events, frames, args, watch, receive };
}

test("remote events use the selected host's private stream and never relay snapshots or native events", async t => {
  const { cloud, engine, events, frames, args, watch, receive } = await setupWatch(t);
  await assert.rejects(engine.handleInboundCloudRpc({ method: "cloud_remote_watch", args }), /仅限/);
  for (const invalid of [{ userId: "bob" }, { targetDeviceId: "local" }, { targetDeviceId: "web" }, { watchId: "" }]) {
    await assert.rejects(watch(invalid));
  }
  cloud.rpcWatcherCount = 1; // A local viewer must not see a peer's events.
  const delta = { channelId: "channel", runId: "run", assistantId: "assistant", text: "typing" };
  const frame = { type: "rpc:event", event: "agent-delta", sourceDeviceId: "host", payload: { ...delta, extra: "unused" } };
  await receive(frame);
  await watch();
  assert.deepEqual(frames, [{ type: "rpc:subscribe", targetDeviceId: "host" }]);
  await receive({ ...frame, sourceDeviceId: "other" });
  await receive({ ...frame, event: "cloud-state-update" });
  await receive({ ...frame, event: "agent-delta", payload: { text: "unscoped" } });
  await receive({ ...frame, event: "plugin-event" });
  await receive({ type: "workspace:updated" });
  assert.deepEqual(events, []);
  await receive(frame);
  await receive({ ...frame, event: "agent-event", payload: { channelId: "channel", messages: ["private"] } });
  const chunk = { type: "rpc:chunk", event: "agent-event", kind: "rpc:event", sourceDeviceId: "host", totalChunks: 2 };
  await receive({ ...chunk, chunkIndex: 0 });
  await receive({ ...chunk, chunkIndex: 1 });
  await receive({ ...chunk, event: "cloud-state-update", chunkIndex: 0 });
  await receive({ type: "workspace:updated", sourceDeviceId: "host", matterIds: ["private"] });
  assert.deepEqual(events, [
    ["agent-delta", delta], ["conversation-updated", { channelId: "channel" }],
    ["conversation-updated", {}], ["cloud-workspace-updated", { changedTypes: ["live_state"] }],
  ].map(([event, payload]) => ({
    name: "cloud-remote-event", payload: { watchId: "frame-a", targetDeviceId: "host", event, payload },
  })));
  assert.equal(frames.length, 1);
});

test("watch switches survive reconnects but ignore old closes, expired leases, and late events", async t => {
  const { events, frames, watch, receive } = await setupWatch(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await watch();
  const next = { watchId: "frame-b", targetDeviceId: "other" };
  await watch(next);
  await watch({ enabled: false });
  assert.deepEqual(frames, [
    { type: "rpc:subscribe", targetDeviceId: "host" },
    { type: "rpc:unsubscribe", targetDeviceId: "host" },
    { type: "rpc:subscribe", targetDeviceId: "other" },
  ]);
  await receive({ type: "welcome", capabilities: ["workspace_device.v1"] });
  assert.deepEqual(frames.at(-1), { type: "rpc:subscribe", targetDeviceId: "other" });
  const update = { type: "workspace:updated", sourceDeviceId: "other" };
  await receive({ ...update, sourceDeviceId: "host" });
  t.mock.timers.tick(45_000);
  await watch(next);
  t.mock.timers.tick(99_999);
  await receive(update);
  assert.deepEqual(events.filter(e => e.name === "cloud-remote-event").map(e => e.payload.watchId), ["frame-b"]);
  t.mock.timers.tick(1);
  assert.deepEqual(frames.at(-1), { type: "rpc:unsubscribe", targetDeviceId: "other" });
  await receive(update);
  assert.equal(events.filter(e => e.name === "cloud-remote-event").length, 1);
  t.mock.timers.reset();
});

test("device removal, access loss and sign-out release the selected watch without forwarding more data", async t => {
  const { cloud, events, frames, watch, receive } = await setupWatch(t);
  const devices = cloud.devices;
  const update = { type: "workspace:updated", sourceDeviceId: "host" };
  await watch();
  await watch({ enabled: false });
  await receive(update);
  await watch();
  await receive({ type: "presence:update", devices: [] });
  await receive({ type: "presence:update", devices });
  await receive(update);
  await watch();
  await receive({ type: "pong", personalCloudEnabled: false });
  await assert.rejects(watch(), /个人云服务/);
  await receive({ type: "pong", personalCloudEnabled: true });
  await receive(update);
  await watch();
  cloud.state.user = { id: "bob" };
  await receive(update);
  assert.equal(events.filter(e => e.name === "cloud-remote-event").length, 0);
  assert.equal(frames.filter(f => f.type === "rpc:unsubscribe").length, 4);
});

test("large relay files with identical names can both be ingested by the receiving workspace", async t => {
  const { cloud, store } = await setup(t);
  let source = 0;
  cloud.authenticatedJson = async () => ({
    filename: "brief.txt", mimeType: "text/plain", downloadUrl: "https://test.invalid/download",
  });
  cloud.fetchImpl = async () => new Response(Buffer.alloc(80_000, ++source));
  const first = await cloud.downloadRelayAttachment("file-a", "same-turn");
  const second = await cloud.downloadRelayAttachment("file-b", "same-turn");
  assert.notEqual(first.localPath, second.localPath);
  const saved = store.saveInputAttachments([first, second].map(file => ({
    name: file.filename, mimeType: file.mimeType, stagedPath: file.localPath,
  })), null, null);
  assert.deepEqual(saved.map(file => [file.name, file.size]), [["brief.txt", 80_000], ["brief.txt", 80_000]]);
  assert.notEqual(saved[0].id, saved[1].id);
});
