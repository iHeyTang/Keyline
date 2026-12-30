import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  invokeDesktopMatterRpc,
  isRemotePeerDeviceId,
  mergePeerAgents,
  mergePeerProjects,
  mergePeerProviders,
  resolveRemoteCommandMethod,
  resolveRemoteMatterTarget,
} from "./desktop-matter-router.ts";

const localDevice = {
  deviceId: "dev_local",
  name: "MacBook Pro",
  platform: "macos",
  online: true,
  isCurrent: true,
};

const onlinePeer = {
  deviceId: "dev_studio",
  name: "Mac Studio",
  platform: "macos",
  online: true,
  isCurrent: false,
};

const offlinePeer = {
  deviceId: "dev_mini",
  name: "Mac mini",
  platform: "macos",
  online: false,
  isCurrent: false,
};

const cloudStatus = {
  signedIn: true,
  serverUrl: "https://cloud.keyline.dev",
  user: { id: "user_1", email: "owner@example.com" },
  deviceId: "dev_local",
  deviceName: "MacBook Pro",
  devices: [localDevice, onlinePeer, offlinePeer],
  wsStatus: "connected",
};

const matters = [
  {
    task: { id: "task_local", title: "Local task" },
    sourceDeviceId: "dev_local",
    sourceDeviceName: "MacBook Pro",
  },
  {
    task: { id: "task_remote_online", title: "Studio task" },
    sourceDeviceId: "dev_studio",
    sourceDeviceName: "Mac Studio",
  },
  {
    task: { id: "task_remote_offline", title: "Mini task" },
    sourceDeviceId: "dev_mini",
    sourceDeviceName: "Mac mini",
    sourceDeviceOffline: true,
    sourceCachedAt: 1735500000000,
  },
];

const approvals = [
  {
    id: "ap_local",
    taskId: "task_local",
  },
  {
    id: "ap_remote",
    taskId: "task_remote_online",
    requestDeviceId: "dev_studio",
    requestDeviceName: "Mac Studio",
  },
];

test("isRemotePeerDeviceId distinguishes local and remote device ids", () => {
  assert.equal(isRemotePeerDeviceId(undefined, "dev_local"), false);
  assert.equal(isRemotePeerDeviceId("local", "dev_local"), false);
  assert.equal(isRemotePeerDeviceId("dev_local", "dev_local"), false);
  assert.equal(isRemotePeerDeviceId("dev_studio", "dev_local"), true);
});

test("resolveRemoteMatterTarget resolves local vs online/offline peer matters and approvals", () => {
  assert.equal(
    resolveRemoteMatterTarget({
      taskId: "task_local",
      matters,
      approvals,
      cloudStatus,
      enabled: true,
    }),
    null,
  );

  assert.equal(
    resolveRemoteMatterTarget({
      taskId: "task_remote_online",
      matters,
      approvals,
      cloudStatus,
      enabled: false,
    }),
    null,
  );

  const onlineTarget = resolveRemoteMatterTarget({
    taskId: "task_remote_online",
    matters,
    approvals,
    cloudStatus,
    enabled: true,
  });
  assert.ok(onlineTarget);
  assert.equal(onlineTarget.deviceId, "dev_studio");
  assert.equal(onlineTarget.deviceName, "Mac Studio");
  assert.equal(onlineTarget.online, true);
  assert.equal(onlineTarget.serverUrl, "https://cloud.keyline.dev");
  assert.equal(onlineTarget.userId, "user_1");

  const offlineTarget = resolveRemoteMatterTarget({
    taskId: "task_remote_offline",
    matters,
    approvals,
    cloudStatus,
    enabled: true,
  });
  assert.ok(offlineTarget);
  assert.equal(offlineTarget.deviceId, "dev_mini");
  assert.equal(offlineTarget.online, false);
  assert.equal(offlineTarget.cachedAt, 1735500000000);

  const approvalTarget = resolveRemoteMatterTarget({
    approvalId: "ap_remote",
    matters,
    approvals,
    cloudStatus,
    enabled: true,
  });
  assert.ok(approvalTarget);
  assert.equal(approvalTarget.deviceId, "dev_studio");
});

test("invokeDesktopMatterRpc routes local directly, forwards online peer via cloud_remote_workspace, and rejects offline peer", async () => {
  const calls = [];
  const fakeRpc = async (method, args) => {
    calls.push({ method, args });
    return { ok: true, method };
  };

  await invokeDesktopMatterRpc("matter_xray", { taskId: "task_local" }, null, fakeRpc);
  assert.deepEqual(calls[0], {
    method: "matter_xray",
    args: { taskId: "task_local" },
  });

  const onlineTarget = resolveRemoteMatterTarget({
    taskId: "task_remote_online",
    matters,
    approvals,
    cloudStatus,
    enabled: true,
  });
  await invokeDesktopMatterRpc("matter_instruct", { taskId: "task_remote_online", instruction: "hi" }, onlineTarget, fakeRpc);
  assert.deepEqual(calls[1], {
    method: "cloud_remote_workspace",
    args: {
      serverUrl: "https://cloud.keyline.dev",
      userId: "user_1",
      targetDeviceId: "dev_studio",
      method: "matter_instruct",
      args: { taskId: "task_remote_online", instruction: "hi" },
    },
  });

  const offlineTarget = resolveRemoteMatterTarget({
    taskId: "task_remote_offline",
    matters,
    approvals,
    cloudStatus,
    enabled: true,
  });
  await assert.rejects(
    () => invokeDesktopMatterRpc("matter_instruct", { taskId: "task_remote_offline" }, offlineTarget, fakeRpc),
    /Mac mini.*离线|offline/i,
  );
});

test("resolveRemoteCommandMethod and peer metadata mergers behave cleanly", () => {
  assert.equal(resolveRemoteCommandMethod("agent_task_stop"), "background_stop");
  assert.equal(resolveRemoteCommandMethod("agent_task_retry"), "background_retry");
  assert.equal(resolveRemoteCommandMethod("unknown_cmd"), null);

  const mergedAgents = mergePeerAgents(
    [{ id: "a1", name: "Local A1" }, { id: "a2", name: "Local A2" }],
    [{ id: "a2", name: "Remote A2" }, { id: "a3", name: "Remote A3" }],
  );
  assert.deepEqual(mergedAgents.map((a) => `${a.id}:${a.name}`), ["a1:Local A1", "a2:Remote A2", "a3:Remote A3"]);

  const mergedProviders = mergePeerProviders(
    [{ id: "p_local", name: "Local" }],
    [{ id: "p_remote", name: "Remote" }],
  );
  assert.deepEqual(mergedProviders.map((p) => p.id), ["p_remote"]);

  const mergedProjects = mergePeerProjects(
    [{ id: "proj_1", name: "Local P1" }],
    [{ id: "proj_2", name: "Remote P2" }],
  );
  assert.deepEqual(mergedProjects.map((p) => p.id), ["proj_1", "proj_2"]);
});

test("regression guard: desktop TasksView selection opens remote matters in place and MatterXrayView uses matterRpc", () => {
  const windowSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const onSelectBlock = windowSrc.slice(
    windowSrc.indexOf("onSelectMatter={(matterId) => {"),
    windowSrc.indexOf("showWiki={projectWikiActive}"),
  );
  assert.ok(onSelectBlock.length > 0, "expected onSelectMatter block in AgentWorkspaceWindow.tsx");
  assert.doesNotMatch(onSelectBlock, /openRemoteDevice\(/, "selecting a remote matter must not hijack into RemoteWorkbench");

  const xraySrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const rawRpcCalls = xraySrc.match(/invoke(?:<[^>]+>)?\("agent_workspace_rpc"/g) ?? [];
  assert.equal(rawRpcCalls.length, 1, "only callMatterRpc fallback should invoke agent_workspace_rpc directly in MatterXrayView");
  assert.match(xraySrc, /useMatterHistory\(liveXray,\s*loadLiveEarlier,\s*callMatterRpc\)/, "MatterXrayView must pass callMatterRpc into useMatterHistory");
  assert.match(xraySrc, /callMatterRpc<Artifact>\("artifact_get"/, "MatterXrayView artifact links must route via callMatterRpc");

  const traceSrc = readFileSync(new URL("./RunExecutionTrace.tsx", import.meta.url), "utf8");
  assert.match(traceSrc, /pages\?\.readToolOutput/, "RunExecutionTrace deferred tool output must respect ConversationPagesContext");
});
