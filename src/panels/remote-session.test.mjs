import assert from "node:assert/strict";
import test from "node:test";
import { RemoteSession } from "./remote-session.ts";
import { selectWebDraftScope, workspaceStorageKey } from "./draft-cache.ts";

const host = { deviceId: "office", platform: "darwin", online: true, name: "Office" };
const peer = { deviceId: "home", platform: "win32", online: true, name: "Home" };
const state = {
  serverUrl: "https://cloud.invalid", user: { id: "user" }, signedIn: true,
  deviceId: "local", deviceName: "Laptop", devices: [host, peer], wsStatus: "connected",
  remotePendingApprovals: [host, peer].map(d => ({ approvalId: d.deviceId + "-request", requestDeviceId: d.deviceId })),
  activeRemoteRuns: [{ targetDeviceId: "home" }],
};

function setup(t, reply = () => ({})) {
  const calls = [];
  const selections = [];
  const props = { device: host, status: state, onClose: () => selections.push("local"), onSelect: d => selections.push(d.deviceId) };
  const session = new RemoteSession(props, async (cmd, params) => {
    calls.push({ cmd, ...params });
    if (cmd === "agent_workspace_rpc" && params.method === "cloud_remote_workspace") return reply(params.args);
  });
  t.after(() => session.dispose());
  return { session, calls, selections, props, rpc: (method, args) => session.invoke("agent_workspace_rpc", { method, args }) };
}

test("selecting a host keeps workspace reads, sends and approvals on that computer", async t => {
  const { session, selections, calls, rpc } = setup(t);
  const menu = session.menu;
  assert.equal(menu.activeId, "office");
  assert.equal(menu.localId, "local");
  for (const id of ["office", "unknown", "home", "local"]) menu.select(id);
  assert.deepEqual(selections, ["home", "local"]);
  const status = await rpc("cloud_status_get");
  assert.equal(status.workstationId, "office");
  assert.deepEqual(status.remotePendingApprovals.map(a => a.approvalId), ["office-request"]);
  await session.readConversationPage("same", "older");
  await session.readRunTrace("run", { taskId: "task" });
  await session.invoke("agent_send", { request: { channelId: "same", text: "hello", requestId: "retry" } });
  await session.invoke("agent_artifact_read", { id: "f", offset: 0 });
  const receipt = await rpc("cloud_approval_resolve", { id: "office-request", status: "approved" });
  assert.equal(receipt.sent, true);
  assert.deepEqual(receipt.status.remotePendingApprovals, []);
  await assert.rejects(rpc("send", { targetDeviceId: "home" }));
  await assert.rejects(session.invoke("agent_secret_approval_submit"));
  await assert.rejects(session.invoke("agent_open_terminal_dir"));
  assert.deepEqual(calls.map(c => c.args.method), ["snapshot", "run_trace", "send", "artifact_read", "cloud_approval_resolve"]);
  for (const c of calls) {
    assert.equal(c.cmd, "agent_workspace_rpc");
    assert.equal(c.method, "cloud_remote_workspace");
    assert.equal(c.args.targetDeviceId, "office");
    assert.equal(c.args.userId, state.user.id);
    assert.equal(c.args.serverUrl, state.serverUrl);
  }
  assert.deepEqual(calls[0].args.args, { channelId: "same", conversationPage: true, beforeRunId: "older" });
  assert.equal(calls[2].args.args.requestId, "retry");
  assert.equal(calls[4].args.args.approvalId, "office-request");
});

test("offline computer rejects mutations cleanly and recovers when the selected device comes back", async t => {
  const { session, calls, rpc, props } = setup(t, ({ method }) => method === "channel_workspace_bundle"
    ? { workspaceOffline: true } : { ok: true });
  await rpc("channel_workspace_bundle");
  assert.equal(session.device.online, false);
  assert.equal(session.menu.options.find(d => d.deviceId === "office").online, false);
  assert.equal((await rpc("cloud_status_get")).devices[0].online, false);
  await assert.rejects(rpc("approval_resolve"));
  await assert.rejects(session.invoke("agent_artifact_read"));
  await assert.rejects(rpc("matter_create", { text: "later", requestId: "retry" }));
  assert.deepEqual(calls.filter(c => c.method === "cloud_remote_workspace").map(c => c.args.method),
    ["channel_workspace_bundle"]);
  const offline = { ...host, online: false };
  session.update({ ...props, device: offline, status: { ...state, devices: [offline, peer] } });
  session.update(props);
  assert.equal(session.device.online, true);
});

test("a remote view receives only its own live events and releases the subscription on exit", async t => {
  const { session, calls, rpc } = setup(t);
  const received = [];
  for (const name of ["agent-delta", "cloud-state-update", "conversation-updated", "cloud-workspace-updated"]) {
    await session.listen(name, ({ event }) => received.push(event));
  }
  await rpc("channel_workspace_bundle");
  await rpc("channel_workspace_bundle");
  assert.equal(calls.filter(c => c.method === "cloud_remote_watch").length, 1);
  const watch = calls.find(c => c.method === "cloud_remote_watch").args;
  assert.equal(watch.enabled, true);
  const event = { watchId: watch.watchId, targetDeviceId: host.deviceId, event: "agent-delta", payload: {} };
  session.receive({ ...event, watchId: "stale" });
  session.receive({ ...event, targetDeviceId: "home" });
  session.receive({ ...event, event: "cloud-state-update" });
  session.receive(event);
  session.receive({ ...event, event: "conversation-updated" });
  session.receive({ ...event, event: "cloud-workspace-updated" });
  session.dispose();
  session.receive(event);
  assert.deepEqual(received, ["agent-delta", "conversation-updated", "cloud-workspace-updated"]);
  assert.deepEqual(calls.at(-1).args, { ...watch, enabled: false });
});

test("late reads are discarded on account change, device removal, or loss of cloud access", async t => {
  for (const change of [{ signedIn: false }, { user: { id: "other" } }, { serverUrl: "https://example.invalid" },
    { devices: [peer] }, { personalCloudEnabled: false }]) {
    const { promise, resolve } = Promise.withResolvers();
    const { session, props, calls, rpc } = setup(t, () => promise);
    const pending = rpc("channel_workspace_bundle");
    session.update({ ...props, status: { ...state, ...change } });
    resolve({ workspaceOffline: false });
    await assert.rejects(pending);
    await assert.rejects(rpc("send", { text: "stale" }));
    assert.equal(calls.length, 1);
  }
});

test("navigation, channel permissions and drafts are independent of the local device and other logins", () => {
  for (const key of ["keyline.agent.channelSafetyOverrides", "keyline.paperclip.section", "keyline.agent.v2.lastTopicId"]) {
    selectWebDraftScope("alice", "office");
    const first = workspaceStorageKey(key);
    assert.notEqual(first, key);
    selectWebDraftScope("bob", "office");
    assert.notEqual(workspaceStorageKey(key), first);
    selectWebDraftScope("alice", "home");
    assert.notEqual(workspaceStorageKey(key), first);
    selectWebDraftScope("alice", "office");
    assert.equal(workspaceStorageKey(key), first);
  }
});

test("a host changing its active organization cannot redirect the viewer's draft", async t => {
  const { session, rpc, calls } = setup(t, ({ args }) => ({ activeOrgId: args.orgId || "org-a" }));
  await rpc("channel_workspace_bundle");
  await rpc("channel_workspace_bundle", { channelId: "selected" });
  assert.equal(calls.at(-1).args.args.orgId, "org-a");
  await rpc("channel_workspace_bundle", { orgId: "org-b" });
  await session.invoke("agent_send", { request: { text: "next", channelId: "chat" } });
  assert.equal(calls.at(-1).args.args.orgId, "org-b");
  await session.menu.openInBrowser();
  assert.deepEqual(calls.at(-1), { cmd: "agent_runtime_open_url", url: "https://cloud.invalid/app/?device=office" });
});

test("freeRemoteAccess keeps the remote session active when Personal Cloud is inactive", async t => {
  const { session, props, rpc } = setup(t);
  session.update({ ...props, status: { ...state, personalCloudEnabled: false, freeRemoteAccess: true } });
  await rpc("channel_workspace_bundle");
  await session.invoke("agent_send", { request: { text: "free remote message", channelId: "chat" } });
});

test("marketplace cloud catalog/account RPCs run on local account while installed history routes to target computer", async t => {
  const { calls, rpc } = setup(t);
  for (const method of [
    "marketplace_catalog_list",
    "marketplace_template_detail",
    "marketplace_mine_list",
    "marketplace_toggle_star",
    "marketplace_update_published",
    "marketplace_delete_published",
    "marketplace_report",
  ]) {
    await rpc(method, { slug: "demo" });
  }
  await rpc("marketplace_installed_list");
  await rpc("marketplace_check_updates", { spaceId: "space-1" });

  const accountCalls = calls.filter(c => c.method !== "cloud_remote_workspace");
  const remoteCalls = calls.filter(c => c.method === "cloud_remote_workspace");
  assert.deepEqual(accountCalls.map(c => c.method), [
    "marketplace_catalog_list",
    "marketplace_template_detail",
    "marketplace_mine_list",
    "marketplace_toggle_star",
    "marketplace_update_published",
    "marketplace_delete_published",
    "marketplace_report",
  ]);
  assert.deepEqual(remoteCalls.map(c => c.args.method), [
    "marketplace_installed_list",
    "marketplace_check_updates",
  ]);
  assert.deepEqual(remoteCalls[1].args.args, { spaceId: "space-1" });
});
