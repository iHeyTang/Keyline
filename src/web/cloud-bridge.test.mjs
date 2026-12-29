import assert from "node:assert/strict";
import test from "node:test";
import { CloudApiError, CloudWebBridge, isTerminalWebRefreshError } from "./cloud-bridge.ts";

function installMockBrowserEnv({ fetchImpl, onCreateSocket }) {
  const storage = new Map();
  const tabStorage = new Map();
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevWebSocket = globalThis.WebSocket;

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this.sent = [];
      onCreateSocket(this);
    }

    send(data) {
      this.sent.push(String(data));
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }

    triggerOpen() {
      this.readyState = 1;
      this.onopen?.({});
    }

    triggerClose(code = 1006, reason = "") {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
  }

  const listeners = new Map();
  const mockWindow = {
    location: new URL("https://cloud.test/app/"),
    history: {
      replaceState(_state, _title, path) { mockWindow.location.href = new URL(path, mockWindow.location).href; },
    },
    sessionStorage: {
      getItem: key => tabStorage.get(key) ?? null,
      setItem: (key, value) => tabStorage.set(key, value),
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    setTimeout: (fn, delay) => setTimeout(fn, Math.min(delay, 30)),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, delay) => setInterval(fn, delay),
    clearInterval: (id) => clearInterval(id),
    addEventListener: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    dispatchEvent: (event, payload) => {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
  };

  globalThis.window = mockWindow;
  globalThis.fetch = fetchImpl;
  globalThis.WebSocket = MockWebSocket;

  return {
    storage,
    dispatchWindowEvent: (event, payload) => mockWindow.dispatchEvent(event, payload),
    restore() {
      globalThis.window = prevWindow;
      globalThis.fetch = prevFetch;
      globalThis.WebSocket = prevWebSocket;
    },
  };
}

const mac = { deviceId: "mac_1", name: "Mac", platform: "darwin", online: true };
const laptop = { deviceId: "pc_2", name: "Laptop", platform: "win32", online: false };
const webUser = {
  user: { id: "workspace-user" }, deviceId: "web", accessToken: "test-access", refreshToken: "test-refresh",
  expiresAt: Date.now() + 600_000,
};

function loadComputers(bridge, devices = [mac]) {
  bridge.meta = { capabilities: ["workspace_device.v1"] };
  bridge.applyDevices(devices);
  bridge.emitState();
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

test("isTerminalWebRefreshError distinguishes 401/revoked errors from transient 502/network failures", () => {
  assert.equal(isTerminalWebRefreshError(new CloudApiError("invalid", { status: 401, code: "INVALID_REFRESH_TOKEN" })), true);
  assert.equal(isTerminalWebRefreshError(new CloudApiError("revoked", { status: 401, code: "DEVICE_REVOKED" })), true);
  assert.equal(isTerminalWebRefreshError(new CloudApiError("unauthorized", { status: 401 })), true);
  assert.equal(isTerminalWebRefreshError(new CloudApiError("Bad Gateway", { status: 502 })), false);
  assert.equal(isTerminalWebRefreshError(new CloudApiError("Service Unavailable", { status: 503 })), false);
  assert.equal(isTerminalWebRefreshError(new TypeError("Failed to fetch")), false);
});

test("CloudWebBridge preserves session and keeps reconnecting when /v1/auth/refresh gets 502 during cloud update", async () => {
  const sockets = [];
  let refreshAttempts = 0;

  const env = installMockBrowserEnv({
    onCreateSocket: (sock) => {
      sockets.push(sock);
      queueMicrotask(() => {
        if (sock.readyState === 0) sock.triggerOpen();
      });
    },
    fetchImpl: async (path) => {
      if (String(path) === "/v1/auth/refresh") {
        refreshAttempts += 1;
        if (refreshAttempts <= 2) {
          return new Response("502 Bad Gateway", { status: 502 });
        }
        return new Response(JSON.stringify({
          user: { id: "u1", email: "web@keyline.ai", displayName: "Web", plan: "beta", region: "cn-hangzhou" },
          tokens: { accessToken: "web-tok-v2", refreshToken: "web-ref-v2", expiresAt: Date.now() + 900_000 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u1", email: "web@keyline.ai", displayName: "Web", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_12345678",
      deviceName: "Mac 浏览器",
      accessToken: "web-tok-v1",
      refreshToken: "web-ref-v1",
      expiresAt: Date.now() - 10_000,
    }));

    const bridge = new CloudWebBridge();
    bridge.connectRealtime();

    await waitUntil(() => bridge.getSnapshot().wsStatus === "connected" && sockets.length === 1);
    assert.equal(refreshAttempts, 3);
    assert.ok(bridge.getSnapshot().session !== null, "transient 502 must not log out web session");
    assert.equal(bridge.getSnapshot().session?.accessToken, "web-tok-v2");
    assert.ok(sockets[0].url.includes("token=web-tok-v2"));
    bridge.disconnectRealtime();
  } finally {
    env.restore();
  }
});

test("CloudWebBridge clears session and stops reconnecting on terminal 401 INVALID_REFRESH_TOKEN", async () => {
  const sockets = [];
  let refreshAttempts = 0;

  const env = installMockBrowserEnv({
    onCreateSocket: (sock) => sockets.push(sock),
    fetchImpl: async (path) => {
      if (String(path) === "/v1/auth/refresh") {
        refreshAttempts += 1;
        return new Response(JSON.stringify({
          ok: false,
          code: "INVALID_REFRESH_TOKEN",
          message: "登录凭证无效，请重新登录。",
        }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u1", email: "web@keyline.ai", displayName: "Web", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_12345678",
      deviceName: "Mac 浏览器",
      accessToken: "web-tok-v1",
      refreshToken: "web-ref-revoked",
      expiresAt: Date.now() - 10_000,
    }));

    const bridge = new CloudWebBridge();
    bridge.connectRealtime();

    await waitUntil(() => bridge.getSnapshot().session === null && bridge.getSnapshot().wsStatus === "disconnected");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(refreshAttempts, 1);
    assert.equal(sockets.length, 0);
    assert.equal(env.storage.has("keyline_cloud_web_session_v1"), false);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge normalizes incoming remote approvals with id & approvalId and markApprovalResolved updates snapshot immediately", async () => {
  const sockets = [];
  const env = installMockBrowserEnv({
    onCreateSocket: (sock) => {
      sockets.push(sock);
      queueMicrotask(() => {
        if (sock.readyState === 0) sock.triggerOpen();
      });
    },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { messages: [], runs: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u1", email: "phone@keyline.ai", displayName: "Phone", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_iphone_1",
      deviceName: "iPhone 浏览器",
      accessToken: "tok-valid",
      refreshToken: "ref-valid",
      expiresAt: Date.now() + 900_000,
    }));

    const bridge = new CloudWebBridge();
    bridge.meta = { capabilities: ["workspace_device.v1"] };
    const stateEvents = [];
    bridge.addEventListener("cloud-state-update", (snap) => stateEvents.push(snap));
    bridge.connectRealtime();
    try {
      await waitUntil(() => sockets.length === 1 && bridge.getSnapshot().wsStatus === "connected");

      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          devices: [mac],
        }),
      });
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "approval:request",
          approvalId: "appr_100",
          requestDeviceId: "mac_1",
          requestDeviceName: "MacBook Pro",
          actionKind: "destructive_command",
          title: "运行测试",
          summary: "npm test",
          status: "pending",
          createdAt: 1000,
        }),
      });

      const beforeSnap = bridge.getSnapshot();
      assert.equal(beforeSnap.pendingApprovals.length, 1);
      assert.equal(beforeSnap.pendingApprovals[0]?.id, "appr_100");
      assert.equal(beforeSnap.pendingApprovals[0]?.approvalId, "appr_100");

      bridge.markApprovalResolved("appr_100");
      assert.equal(bridge.getSnapshot().pendingApprovals.length, 0);
      const lastState = stateEvents[stateEvents.length - 1];
      assert.equal(Array.isArray(lastState?.remotePendingApprovals), true);
      assert.equal(lastState.remotePendingApprovals.length, 0);
    } finally {
      bridge.disconnectRealtime();
    }
  } finally {
    env.restore();
  }
});

test("web tauri-core-shim returns full CloudStatusSnapshotView for cloud_approval_resolve and forwards id fallback for approval_resolve", async () => {
  const rpcCalls = [];
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path, init) => {
      if (String(path) === "/v1/workspace/rpc") {
        const body = JSON.parse(String(init?.body || "{}"));
        rpcCalls.push(body);
        return new Response(JSON.stringify({
          ok: true,
          result: { ok: true, approvalId: body.args?.approvalId, status: body.args?.status },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  try {
    const { cloudBridge } = await import("./cloud-bridge.ts");
    const { invoke } = await import("./tauri-core-shim.ts");
    cloudBridge.session = {
      user: { id: "u1", email: "phone@keyline.ai", displayName: "Phone", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_iphone_2",
      deviceName: "iPhone 浏览器",
      accessToken: "tok-valid",
      refreshToken: "ref-valid",
      expiresAt: Date.now() + 900_000,
    };
    loadComputers(cloudBridge);
    cloudBridge.pendingApprovals = [
      { requestDeviceId: "mac_1", id: "appr_banner_1", approvalId: "appr_banner_1", title: "批准命令", status: "pending" },
      { requestDeviceId: "mac_1", id: "appr_dock_2", approvalId: "appr_dock_2", title: "批准计划", status: "pending" },
    ];

    const cloudRes = await invoke("agent_workspace_rpc", {
      method: "cloud_approval_resolve",
      args: { approvalId: "appr_banner_1", targetDeviceId: "mac_1", status: "approved", chosenOptionId: "accept" },
    });
    assert.equal(cloudRes.sent, true);
    assert.equal(typeof cloudRes.status, "object");
    assert.equal(cloudRes.status.signedIn, true);
    assert.equal(cloudRes.status.remotePendingApprovals.length, 1);
    assert.equal(cloudRes.status.remotePendingApprovals[0]?.approvalId, "appr_dock_2");

    const dockRes = await invoke("agent_workspace_rpc", {
      method: "approval_resolve",
      args: { id: "appr_dock_2", status: "approved", chosenOptionId: "accept" },
    });
    assert.equal(dockRes.ok, true);
    assert.equal(rpcCalls[1]?.args?.approvalId, "appr_dock_2");
    assert.equal(cloudBridge.getSnapshot().pendingApprovals.length, 0);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge recovers when WebSocket emits onerror without onclose during handshake", async () => {
  const sockets = [];
  const env = installMockBrowserEnv({
    onCreateSocket: (sock) => {
      const idx = sockets.length;
      sockets.push(sock);
      queueMicrotask(() => {
        if (sock.readyState !== 0) return;
        if (idx === 0) {
          sock.onerror?.(new Event("error"));
          return;
        }
        sock.triggerOpen();
      });
    },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u1", email: "phone@keyline.ai", displayName: "Phone", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_iphone_3",
      deviceName: "iPhone 浏览器",
      accessToken: "tok-valid",
      refreshToken: "ref-valid",
      expiresAt: Date.now() + 900_000,
    }));

    const bridge = new CloudWebBridge();
    bridge.connectRealtime();
    await waitUntil(() => sockets.length === 2 && bridge.getSnapshot().wsStatus === "connected", 4000);
    assert.equal(bridge.getSnapshot().wsStatus, "connected");
    bridge.disconnectRealtime();
  } finally {
    env.restore();
  }
});

test("compact conversation pages and deferred traces stay scoped to the selected computer", async () => {
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path, init) => {
      assert.equal(path, "/v1/workspace/rpc");
      return Response.json({ ok: true, result: JSON.parse(init.body) });
    },
  });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    await assert.rejects(bridge.readConversationPage("chat"));
    await assert.rejects(bridge.readRunTrace("run", { channelId: "chat" }));
    loadComputers(bridge);
    assert.deepEqual(await bridge.readConversationPage("chat"), {
      method: "snapshot", args: { channelId: "chat", conversationPage: true, targetDeviceId: mac.deviceId },
    });
    assert.deepEqual(await bridge.readConversationPage("chat", "cursor"), {
      method: "snapshot", args: { channelId: "chat", beforeRunId: "cursor", conversationPage: true, targetDeviceId: mac.deviceId },
    });
    assert.deepEqual(await bridge.readRunTrace("run", { channelId: "chat" }), {
      method: "run_trace", args: { runId: "run", channelId: "chat", targetDeviceId: mac.deviceId },
    });
    loadComputers(bridge, [{ ...mac, online: false }]);
    await assert.rejects(bridge.readRunTrace("run", { taskId: "task" }), /上线后再操作/);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge shares in-flight snapshot reads for the same channel and retries after failure", async () => {
  const defaultRead = Promise.withResolvers();
  const calls = [];
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path, init) => {
      assert.equal(path, "/v1/workspace/rpc");
      const { args } = JSON.parse(init.body);
      calls.push(args);
      if (calls.length === 1) return defaultRead.promise;
      return Response.json({ ok: true, result: args });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "snapshot-user" },
      deviceId: "web-snapshot-reader",
      accessToken: "test-access",
      refreshToken: "test-refresh",
      expiresAt: Date.now() + 900_000,
    }));
    const bridge = new CloudWebBridge();
    loadComputers(bridge);
    const first = bridge.invokeCloudWorkspaceRpc("snapshot");
    const duplicate = bridge.invokeCloudWorkspaceRpc("snapshot", { channelId: " channel:general " });
    const otherChannel = bridge.invokeCloudWorkspaceRpc("snapshot", { channelId: "channel:other" });
    const otherWorkstation = bridge.invokeCloudWorkspaceRpc("snapshot", { channelId: "channel:general", targetDeviceId: "other-device" });
    const failed = Promise.allSettled([first, duplicate]);

    await assert.rejects(otherWorkstation);
    await otherChannel;
    assert.equal(calls.length, 2);
    defaultRead.resolve(Response.json({ message: "Temporarily unavailable" }, { status: 503 }));
    assert.deepEqual((await failed).map((result) => result.status), ["rejected", "rejected"]);

    assert.deepEqual(await bridge.invokeCloudWorkspaceRpc("snapshot"), { targetDeviceId: mac.deviceId });
    assert.equal(calls.length, 3);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge leaves snapshot refresh to the active view and coalesces changes during a read", async () => {
  const firstRead = Promise.withResolvers();
  const sockets = [];
  const calls = [];
  const updates = [];
  const snapshots = [];
  const args = { channelId: "channel:active", targetDeviceId: mac.deviceId };
  const env = installMockBrowserEnv({
    onCreateSocket: (socket) => {
      sockets.push(socket);
      queueMicrotask(() => socket.triggerOpen());
    },
    fetchImpl: async (_path, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) return firstRead.promise;
      return Response.json({ ok: true, result: { ...args, messages: ["fresh"] } });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "snapshot-user" },
      deviceId: "web-snapshot-reader",
      accessToken: "test-access",
      refreshToken: "test-refresh",
      expiresAt: Date.now() + 900_000,
    }));
    const bridge = new CloudWebBridge();
    loadComputers(bridge);
    bridge.connectRealtime();
    try {
      await waitUntil(() => bridge.getSnapshot().wsStatus === "connected");
      bridge.addEventListener("cloud-workspace-updated", (event) => updates.push(event));
      bridge.addEventListener("agent-event", (snapshot) => snapshots.push(snapshot));
      const frame = { type: "workspace:updated", changedTypes: ["message"], channelIds: [args.channelId] };
      sockets[0].onmessage({ data: JSON.stringify(frame) });
      assert.equal(updates.length, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(calls.length, 0, "the Web workspace bundle handles invalidation without a second bridge read");

      const initial = bridge.invokeCloudWorkspaceRpc("snapshot", args);
      await waitUntil(() => calls.length === 1);
      bridge.scheduleChannelSnapshotRefresh(args.channelId);
      bridge.scheduleChannelSnapshotRefresh(args.channelId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(calls.length, 1, "refresh waits for the in-flight read to finish");

      firstRead.resolve(Response.json({ ok: true, result: { ...args, messages: ["old"] } }));
      await initial;
      await waitUntil(() => snapshots.length === 1);
      assert.deepEqual(snapshots[0], { ...args, messages: ["fresh"] });
      assert.deepEqual(calls, [
        { method: "snapshot", args },
        { method: "snapshot", args },
      ]);
    } finally {
      bridge.disconnectRealtime();
    }
  } finally {
    env.restore();
  }
});

test("web add-on services recheck the server capability and use the current browser account", async () => {
  let capabilities = [];
  const requests = [];
  const user = { id: "web-user", email: "web@example.invalid" };
  const env = installMockBrowserEnv({
    fetchImpl: async (path, init) => {
      if (path === "/v1/meta/region") return Response.json({ ok: true, capabilities });
      requests.push([path, init.headers.get("authorization"), init.headers.get("x-keyline-client-kind")]);
      return Response.json({
        ok: true, account: user, isAdmin: true, adminUrl: "/admin/services", plans: [], grants: [], teams: [],
        ai: { enabled: false, remainingPercent: 0, resetsAt: Date.now(), packRemainingPercent: null },
        cloud: { storageMB: null, usedBytes: 0, retentionDays: 1 },
      });
    },
  });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user, deviceId: "web-device", accessToken: "test-access", refreshToken: "test-refresh",
      expiresAt: Date.now() + 600_000,
    }));
    const bridge = new CloudWebBridge();
    assert.equal((await bridge.getEntitlements()).state, "unsupported");
    assert.equal(requests.length, 0);
    capabilities = ["entitlements.v1"];
    const result = await bridge.getEntitlements();
    assert.equal(result.state, "ready");
    assert.equal("isAdmin" in result.summary, false);
    assert.equal("plans" in result.summary, false);
    assert.equal("adminUrl" in result.summary, false);
    assert.equal(result.serverUrl, "https://cloud.test");
    assert.deepEqual(requests, [["/v1/entitlements?bundles=1&view=usage", "Bearer test-access", "web"]]);
  } finally {
    env.restore();
  }
});

test("inactive cloud keeps the web account and devices but blocks remote reads until activation", async () => {
  const calls = [];
  const env = installMockBrowserEnv({ fetchImpl: async path => {
    calls.push(path);
    if (path === "/v1/entitlements?bundles=1&view=usage") return Response.json({
      ok: true, account: webUser.user, plans: [], grants: [],
      ai: { enabled: true, remainingPercent: 100, resetPeriodDays: 7, resetsAt: null },
      cloud: { enabled: true },
    });
    return Response.json({ code: "CLOUD_SERVICE_REQUIRED" }, { status: 403 });
  } });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    bridge.meta = { capabilities: ["workspace_device.v1", "entitlements.v1", "personal_cloud.v1"] };
    bridge.handleWsFrame({ type: "welcome", personalCloudEnabled: false, devices: [mac] });
    assert.equal(bridge.getSnapshot().workstationState, "inactive");
    assert.equal(bridge.getSnapshot().devices[0].deviceId, mac.deviceId);
    assert.equal(bridge.buildCloudStatusSnapshot().signedIn, true);
    assert.equal(bridge.buildCloudStatusSnapshot().personalCloudEnabled, false);
    assert.deepEqual((await bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle")).agents, []);
    await assert.rejects(bridge.invokeCloudWorkspaceRpc("send"), { code: "CLOUD_SERVICE_REQUIRED" });
    assert.deepEqual(calls, []);
    assert.equal((await bridge.getEntitlements()).state, "ready");
    assert.equal(bridge.getSnapshot().workstationState, "selected");
    assert.equal(bridge.getSnapshot().workstation.deviceId, mac.deviceId);
    await assert.rejects(bridge.invokeCloudWorkspaceRpc("snapshot"));
    assert.deepEqual(calls, ["/v1/entitlements?bundles=1&view=usage", "/v1/workspace/rpc"]);
    assert.equal(bridge.getSnapshot().workstationState, "inactive");
    assert.equal(bridge.getSnapshot().workstation, null);
    assert.equal(bridge.getSnapshot().session.user.id, webUser.user.id);
    bridge.handleWsFrame({ type: "pong", personalCloudEnabled: true });
    assert.equal(bridge.getSnapshot().workstationState, "selected");
    bridge.handleWsFrame({ type: "pong", personalCloudEnabled: false });
    assert.equal(bridge.getSnapshot().workstationState, "inactive");
  } finally {
    env.restore();
  }
});

test("the workbench reads entitlement and usage without a workstation", async () => {
  const requests = [];
  const env = installMockBrowserEnv({ fetchImpl: async (path, init) => {
    requests.push([path, init.method ?? "GET", init.headers.get("authorization")]);
    return Response.json({ ok: true, account: webUser.user, grants: [],
      ai: { enabled: true, remainingPercent: 50, resetsAt: null, packRemainingPercent: null },
      cloud: { enabled: false, storageMB: 0, usedBytes: 0, retentionDays: 1 },
    });
  } });
  const { cloudBridge } = await import("./cloud-bridge.ts");
  const { invoke } = await import("./tauri-core-shim.ts");
  try {
    cloudBridge.session = webUser;
    cloudBridge.meta = { capabilities: ["personal_cloud.v1", "entitlements.v1"] };
    cloudBridge.handleWsFrame({ type: "welcome", personalCloudEnabled: false, devices: [] });
    const result = await invoke("agent_workspace_rpc", { method: "cloud_entitlements_get", args: {} });
    assert.equal(result.state, "ready");
    assert.equal(result.summary.account.id, webUser.user.id);
    assert.equal(result.summary.ai.remainingPercent, 50);
    assert.deepEqual(requests, [["/v1/entitlements?bundles=1&view=usage", "GET", "Bearer " + webUser.accessToken]]);
  } finally {
    cloudBridge.session = null;
    cloudBridge.meta = null;
    cloudBridge.resetWorkstation();
    cloudBridge.emitState();
    env.restore();
  }
});

test("free accounts receive team shares and retrieve or revoke their own originals without a workstation", async () => {
  const requests = [];
  const env = installMockBrowserEnv({ fetchImpl: async (path, init) => {
    requests.push([init.method || "GET", path]);
    return Response.json({ ok: true, items: [{ id: "shared" }], downloadUrl: "https://files.test/shared" });
  } });
  const { cloudBridge } = await import("./cloud-bridge.ts");
  const { invoke } = await import("./tauri-core-shim.ts");
  try {
    cloudBridge.session = webUser;
    cloudBridge.resetWorkstation();
    cloudBridge.meta = { capabilities: ["personal_cloud.v1", "workspace_device.v1", "team_relay.v1", "personal_sharing.v1"] };
    cloudBridge.handleWsFrame({ type: "welcome", personalCloudEnabled: false, devices: [] });
    const call = (method, args = {}) => invoke("agent_workspace_rpc", { method, args });
    assert.equal((await call("cloud_status_get")).personalCloudEnabled, false);
    const shared = { spaceId: "lab" };
    await call("team_list");
    assert.equal((await call("marketplace_catalog_list", shared)).items[0].id, "shared");
    await call("personal_resource_unshare", { spaceId: "lab", id: "original" });
    await call("personal_resource_remove", { id: "original" });
    assert.deepEqual(requests, [
      ["GET", "/v1/spaces"],
      ["GET", "/v1/spaces/lab/templates?"],
      ["DELETE", "/v1/marketplace/personal/original/shares/lab"],
      ["DELETE", "/v1/marketplace/personal/original"],
    ]);
  } finally {
    cloudBridge.session = null;
    cloudBridge.meta = null;
    cloudBridge.resetWorkstation();
    cloudBridge.emitState();
    env.restore();
  }
});

test("personal requests and events follow the selected computer, including when it goes offline or is removed", async () => {
  const calls = [];
  const env = installMockBrowserEnv({ fetchImpl: async (path, init) => {
    assert.equal(path, "/v1/workspace/rpc");
    const body = JSON.parse(init.body);
    calls.push(body);
    return Response.json({ ok: false, code: "WORKSTATION_OFFLINE", message: "offline" }, { status: 409 });
  } });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    const devices = [mac, laptop, { deviceId: "web", platform: "web" }, { deviceId: "phone", platform: "ios" }];
    loadComputers(bridge, devices);
    assert.equal(bridge.getSnapshot().workstationState, "all");
    bridge.selectWorkstation("phone");
    bridge.selectWorkstation("web");
    assert.equal(bridge.getSnapshot().workstationState, "all");
    assert.equal(calls.length, 0);
    bridge.selectWorkstation(mac.deviceId);
    const events = [];
    bridge.addEventListener("agent-event", payload => events.push(payload));
    for (const device of [laptop, mac]) {
      bridge.handleWsFrame({ type: "rpc:event", event: "agent-event", sourceDeviceId: device.deviceId, payload: device.name });
      bridge.handleWsFrame({ type: "approval:request", approvalId: device.deviceId, requestDeviceId: device.deviceId });
    }
    assert.deepEqual(events, ["Mac"]);
    assert.deepEqual(bridge.getSnapshot().approvalDeviceIds, new Set([mac.deviceId, laptop.deviceId]));
    assert.deepEqual(bridge.getSnapshot().pendingApprovals.map(a => a.id), [mac.deviceId]);
    await assert.rejects(bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle"), { code: "WORKSTATION_OFFLINE" });
    assert.equal(bridge.buildCloudStatusSnapshot().devices[0].online, false);
    bridge.selectWorkstation(laptop.deviceId);
    assert.equal(bridge.getSnapshot().workstation.online, false);
    assert.equal(bridge.buildCloudStatusSnapshot().workstationId, laptop.deviceId);
    assert.deepEqual(bridge.getSnapshot().pendingApprovals.map(a => a.id), [laptop.deviceId]);
    for (const method of ["send", "matter_create", "matter_instruct", "approval_resolve", "matter_set_disposition", "artifact_read", "workspace_backup_export"]) {
      await assert.rejects(bridge.invokeCloudWorkspaceRpc(method));
    }
    bridge.handleWsFrame({ type: "presence:update", devices: [mac] });
    assert.equal(bridge.getSnapshot().workstationState, "unavailable");
    assert.equal(bridge.getSnapshot().pendingApprovals.length, 0);
    bridge.handleWsFrame({ type: "approval:resolved", approvalId: laptop.deviceId });
    assert.deepEqual(bridge.getSnapshot().approvalDeviceIds, new Set([mac.deviceId]));
    await assert.rejects(bridge.invokeCloudWorkspaceRpc("send"));
    assert.equal(calls.length, 1);
    bridge.handleWsFrame({ type: "presence:update", devices: [mac, { ...laptop, online: true }] });
    assert.equal(bridge.getSnapshot().workstation.online, true);
    assert.equal(bridge.getSnapshot().workstation.deviceId, laptop.deviceId);
  } finally { env.restore(); }
});

test("device links wait for authentication, survive reload in the same account, and fail closed on old servers or unknown targets", async () => {
  let capabilities = ["workspace_device.v1"];
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async path => {
      if (path === "/v1/meta/region") return Response.json({ ok: true, capabilities });
      if (path === "/v1/devices") return Response.json({ devices: [mac, laptop] });
      if (path === "/v1/auth/email/verify") return Response.json({
        user: webUser.user, device: { deviceId: webUser.deviceId, name: "web" }, tokens: webUser,
      });
      assert.fail("Unexpected request " + path);
    },
  });
  const bridge = new CloudWebBridge();
  try {
    window.location.search = "?device=pc_2&invite=team123";
    await bridge.init();
    assert.equal(window.location.search, "?device=pc_2&invite=team123");
    await bridge.verifyEmailOtp({ email: "test@example.test", code: "123456" });
    await waitUntil(() => bridge.getSnapshot().workstation?.deviceId === laptop.deviceId);
    assert.equal(window.location.search, "?invite=team123");
    const reload = new CloudWebBridge();
    reload.resetWorkstation();
    loadComputers(reload, [mac, laptop]);
    assert.equal(reload.getSnapshot().workstation.deviceId, laptop.deviceId);
    reload.session = { ...webUser, user: { id: "another-user" } };
    reload.resetWorkstation();
    loadComputers(reload, [mac, laptop]);
    assert.equal(reload.getSnapshot().workstationState, "all");
    window.location.search = "?device=missing";
    reload.resetWorkstation();
    loadComputers(reload, [mac]);
    assert.equal(reload.getSnapshot().workstationState, "unavailable");
    await assert.rejects(reload.invokeCloudWorkspaceRpc("matter_create"));
    capabilities = [];
    await reload.refreshMeta();
    reload.selectWorkstation(mac.deviceId);
    assert.equal(reload.getSnapshot().workstationState, "unsupported");
    await assert.rejects(reload.invokeCloudWorkspaceRpc("send"));
  } finally {
    bridge.disconnectRealtime();
    env.restore();
  }
});

test("switching computers discards late reads and cancels sends still preparing attachments", async () => {
  const first = Promise.withResolvers();
  const env = installMockBrowserEnv({ fetchImpl: async (_path, init) =>
    JSON.parse(init.body).args.targetDeviceId === mac.deviceId ? first.promise : Response.json({ ok: true, result: "second" }),
  });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    const laptopOnline = { ...laptop, online: true };
    loadComputers(bridge, [mac, laptopOnline]);
    bridge.selectWorkstation(mac.deviceId);
    const assertCurrent = bridge.captureWorkstation();
    const initial = bridge.invokeCloudWorkspaceRpc("snapshot", { channelId: "shared" });
    bridge.selectWorkstation(laptopOnline.deviceId);
    assert.throws(assertCurrent);
    assert.equal(await bridge.invokeCloudWorkspaceRpc("snapshot", { channelId: "shared" }), "second");
    first.resolve(Response.json({ ok: true, result: "first" }));
    await assert.rejects(initial);
  } finally { env.restore(); }
});

test("device labels use account API, preserve newer presence and never switch the target", async () => {
  const requests = [];
  const saved = Promise.withResolvers();
  const env = installMockBrowserEnv({ fetchImpl: async (url, options) => {
    requests.push([url, options.method, JSON.parse(options.body)]);
    return requests.length === 1 ? saved.promise : Response.json({ ok: true, device: laptop });
  } });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    loadComputers(bridge, [mac, laptop]);
    bridge.selectWorkstation(mac.deviceId);
    const assertCurrent = bridge.captureWorkstation();
    assert.equal(bridge.buildCloudStatusSnapshot().supportsDeviceRemarks, false);
    assert.equal(bridge.buildCloudStatusSnapshot().supportsPersonalSharing, false);
    await assert.rejects(bridge.setDeviceRemark(laptop.deviceId, "旧版"));
    bridge.meta.capabilities.push("device_remark.v1", "personal_sharing.v1");
    assert.equal(bridge.buildCloudStatusSnapshot().supportsDeviceRemarks, true);
    assert.equal(bridge.buildCloudStatusSnapshot().supportsPersonalSharing, true);
    await assert.rejects(bridge.setDeviceRemark(laptop.deviceId, "a".repeat(33)));
    await assert.rejects(bridge.setDeviceRemark(laptop.deviceId, "a\nb"));
    await assert.rejects(bridge.setDeviceRemark("absent", "abc"));
    assert.equal(requests.length, 0);
    const pending = bridge.setDeviceRemark(laptop.deviceId, "  工作室  ");
    await waitUntil(() => requests.length === 1);
    bridge.handleWsFrame({ type: "presence:update", devices: [mac, { ...laptop, online: true }] });
    saved.resolve(Response.json({ ok: true, device: { ...laptop, remark: "工作室" } }));
    await pending;
    assert.deepEqual(requests[0], ["/v1/devices/pc_2", "PATCH", { remark: "工作室" }]);
    assert.equal(bridge.getSnapshot().devices[1].online, true);
    assert.equal(bridge.getSnapshot().devices[1].remark, "工作室");
    assert.equal(bridge.getSnapshot().devices[1].name, laptop.name);
    await bridge.setDeviceRemark(laptop.deviceId, "  ");
    assert.deepEqual(requests[1][2], { remark: "" });
    assert.equal(bridge.getSnapshot().devices[1].remark, undefined);
    assert.equal(bridge.getSnapshot().workstation.deviceId, mac.deviceId);
    assertCurrent();
  } finally { env.restore(); }
});

test("Web OTP handles inline challenge images, rejects remote images and passes the five digits intact", async () => {
  const email = "signup@example.test";
  const challenge = { id: "image-id", image: "data:image/png;base64,AA==", expiresAt: Date.now() + 90_000 };
  const human = { id: challenge.id, answer: "01234" };
  let image = "https://example.test/not-inline";
  const env = installMockBrowserEnv({
    fetchImpl: async (path, init) => {
      assert.equal(path, "/v1/auth/email/code");
      const body = JSON.parse(init.body);
      if (!body.human) {
        assert.deepEqual(body, { email });
        return Response.json({ code: "HUMAN_VERIFICATION_REQUIRED", challenge: { ...challenge, image } }, { status: 403 });
      }
      assert.deepEqual(body, { email, human });
      return Response.json({ ok: true, sent: true });
    },
  });
  try {
    const bridge = new CloudWebBridge();
    await assert.rejects(bridge.sendEmailOtp(email), err => err instanceof CloudApiError && !err.challenge);
    image = challenge.image;
    await assert.rejects(bridge.sendEmailOtp(email), { challenge });
    assert.equal((await bridge.sendEmailOtp(email, "", human)).sent, true);
  } finally { env.restore(); }
});

test("a stale offline response cannot tear down a newer live workspace", async () => {
  const env = installMockBrowserEnv({});
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    loadComputers(bridge, [mac]);
    const old = Promise.withResolvers();
    bridge.authedJson = () => old.promise;
    const previous = bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle");
    bridge.peers.isDirect = () => true;
    bridge.peers.request = async () => ({ workspaceOffline: false });
    await bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle");
    old.reject(new CloudApiError("offline", { status: 409, code: "WORKSTATION_OFFLINE" }));
    await assert.rejects(previous, { code: "WORKSTATION_OFFLINE" });
    assert.equal(bridge.getSnapshot().workstation.online, true);
    assert.equal(bridge.getSnapshot().lastRecordAt, undefined);
  } finally { env.restore(); }
});

test("direct drafts switch to chunked zero-retention relay upload on fallback or shared size overflow", async () => {
  const uploadIds = new Map(), relays = [];
  const env = installMockBrowserEnv({ fetchImpl: async () => assert.fail("unexpected raw fetch") });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    loadComputers(bridge);
    bridge.authedJson = async (path, request) => {
      if (path === "/v1/workspace/attachment-chunk") {
        const headers = new Headers(request.headers);
        assert.equal(headers.get("content-type"), "application/octet-stream");
        assert.equal(headers.get("x-keyline-target-device"), mac.deviceId);
        const uploadId = headers.get("x-keyline-upload-id");
        const offset = Number(headers.get("x-keyline-offset"));
        const total = Number(headers.get("x-keyline-total"));
        if (!uploadIds.has(uploadId)) uploadIds.set(uploadId, { id: "stg-" + uploadIds.size, bytes: 0 });
        const entry = uploadIds.get(uploadId);
        assert.equal(offset, entry.bytes);
        entry.bytes += request.body.byteLength;
        return { ok: true, stagedAttachmentId: entry.id, complete: entry.bytes === total };
      }
      relays.push(JSON.parse(request.body));
      return { ok: true, result: "sent" };
    };
    bridge.peers.isDirect = () => true;
    const file = new Blob([new Uint8Array(9 * 1024 * 1024)]);
    const draft = await bridge.prepareWorkspaceAttachment(file, "中文名.bin", "application/octet-stream");
    assert.equal(uploadIds.size, 0);
    bridge.peers.request = () => assert.fail("oversized combined message must bypass WebRTC");
    await bridge.invokeCloudWorkspaceRpc("send", { attachments: [draft, draft] });
    assert.equal(uploadIds.size, 2);
    assert.deepEqual(relays[0].args.attachments.map(a => a.stagedAttachmentId), ["stg-0", "stg-1"]);
    bridge.peers.isDirect = () => false;
    await bridge.invokeCloudWorkspaceRpc("send", { attachments: [draft] });
    assert.equal(uploadIds.size, 3);
    assert.equal(relays[1].args.attachments[0].localFile, undefined);
    assert.equal(relays[1].args.targetDeviceId, mac.deviceId);
  } finally { env.restore(); }
});

test("web reports only the selected workspace relay payload and ignores bandwidth-only events", async () => {
  const response = JSON.stringify({ ok: true, result: "私有内容" });
  let request = "";
  const env = installMockBrowserEnv({ fetchImpl: async (url, init) => {
    if (url === "/v1/workspace/rpc") request = init.body;
    return new Response(response);
  } });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const connection = Object.assign(new EventTarget(), { type: "wifi" });
    window.navigator = { connection };
    const listeners = {};
    window.addEventListener = (key, cb) => { listeners[key] = cb; };
    const bridge = new CloudWebBridge();
    loadComputers(bridge);
    let changes = 0;
    bridge.peers.networkChanged = () => { changes++; };
    connection.dispatchEvent(new Event("change"));
    assert.equal(changes, 0);
    connection.type = "cellular";
    connection.dispatchEvent(new Event("change"));
    assert.equal(changes, 1);

    const frames = [];
    bridge.ws = { readyState: 1, send: data => frames.push(JSON.parse(data)) };
    bridge.peers.configure({ capabilities: ["workspace_p2p_metrics.v1", "workspace_p2p_methods.v1"] });
    await bridge.authedJson("/v1/unrelated", { method: "POST", body: "ignored" });
    await bridge.invokeCloudWorkspaceRpc("send", { text: "你好" });
    const event = { type: "rpc:event", sourceDeviceId: mac.deviceId, event: "agent-delta", payload: "内容" };
    const wire = JSON.stringify(event);
    bridge.handleWsFrame({ ...event, sourceDeviceId: laptop.deviceId }, wire);
    bridge.handleWsFrame(event, wire);
    bridge.handleWsFrame(event);
    listeners.pagehide();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].relayBytes, Buffer.byteLength(request + response + wire));
    assert.deepEqual(frames[0].methods.map(m => [m.method, m.relayRequests, m.relayBytes]), [
      ["send", 1, Buffer.byteLength(request + response)], ["event", 1, Buffer.byteLength(wire)],
    ]);
    assert.doesNotMatch(JSON.stringify(frames), /你好|内容|test-access|mac_1|agent-delta/);
  } finally { env.restore(); }
});

test("file reads negotiate bytes only with capable Cloud, preserving authorization and the selected device", async () => {
  const calls = [];
  const env = installMockBrowserEnv({ fetchImpl: async (url, init) => {
    assert.equal(url, "/v1/workspace/rpc");
    const { method, args } = JSON.parse(init.body);
    assert.equal(method, "artifact_read");
    assert.equal(args.targetDeviceId, mac.deviceId);
    assert.equal(init.headers.get("Authorization"), "Bearer test-access");
    calls.push([init.headers.get("Accept"), args.binary]);
    if (!args.binary) return Response.json({ ok: true, result: { base64: "AAE=", nextOffset: null } });
    return new Response(new Uint8Array([0, 1]), { headers: {
      "Content-Type": "application/octet-stream", "X-Keyline-Offset": "0",
      "X-Keyline-Next-Offset": "null", "X-Keyline-Total": "2",
    } });
  } });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    loadComputers(bridge);
    const read = () => bridge.invokeCloudWorkspaceRpc("artifact_read", { id: "a", offset: 0, length: 2, binary: true });
    assert.equal((await read()).base64, "AAE=");
    bridge.meta.capabilities.push("workspace_artifact_binary.v1");
    assert.deepEqual((await read()).bytes, new Uint8Array([0, 1]));
    assert.deepEqual(calls, [[null, undefined], ["application/octet-stream", true]]);
  } finally { env.restore(); }
});

test("free_remote_access.v1 keeps base remote RPCs and approvals active without Personal Cloud while blocking attachments and file reads", async () => {
  const rpcCalls = [];
  const env = installMockBrowserEnv({
    fetchImpl: async (path, init) => {
      if (path === "/v1/workspace/rpc") {
        const body = JSON.parse(init.body);
        rpcCalls.push(body.method);
        return Response.json({ ok: true, result: { ok: true, method: body.method } });
      }
      assert.fail("Unexpected fetch: " + path);
    },
  });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    bridge.meta = {
      capabilities: ["workspace_device.v1", "entitlements.v1", "personal_cloud.v1", "free_remote_access.v1"],
    };
    bridge.handleWsFrame({
      type: "welcome",
      capabilities: ["workspace_device.v1", "personal_cloud.v1", "free_remote_access.v1"],
      personalCloudEnabled: false,
      devices: [mac, { ...laptop, online: true }],
    });
    assert.equal(bridge.getSnapshot().workstationState, "all");
    await assert.rejects(bridge.invokeCloudWorkspaceRpc("artifact_read", { id: "a" }), { code: "CLOUD_SERVICE_REQUIRED" });
    bridge.selectWorkstation(mac.deviceId);
    assert.equal(bridge.getSnapshot().workstationState, "selected");
    assert.equal(bridge.buildCloudStatusSnapshot().freeRemoteAccess, true);

    // Text RPC and approvals flow without Personal Cloud.
    const events = [];
    bridge.addEventListener("agent-event", payload => events.push(payload));
    bridge.handleWsFrame({ type: "rpc:event", event: "agent-event", sourceDeviceId: mac.deviceId, payload: "live" });
    bridge.handleWsFrame({ type: "approval:request", approvalId: "ap-1", requestDeviceId: mac.deviceId });
    assert.deepEqual(events, ["live"]);
    assert.equal(bridge.getSnapshot().pendingApprovals.length, 1);
    assert.deepEqual(await bridge.invokeCloudWorkspaceRpc("send", { text: "hello" }), { ok: true, method: "send" });
    assert.deepEqual(rpcCalls, ["send"]);

    // File/artifact transfers and attachments are blocked both on relay and on P2P direct, without tearing down the session.
    bridge.peers.isDirect = () => true;
    bridge.peers.request = () => assert.fail("P2P must not bypass Personal Cloud file-transfer gate");
    await assert.rejects(
      bridge.prepareWorkspaceAttachment(new Blob(["abc"]), "a.txt", "text/plain"),
      { code: "CLOUD_SERVICE_REQUIRED" },
    );
    for (const [method, args] of [
      ["artifact_read", { id: "a", offset: 0, length: 16 }],
      ["workspace_file_read", { path: "README.md" }],
      ["run_tool_image_read", { id: "img-1" }],
      ["send", { text: "attached", attachments: [{ name: "a.txt", mimeType: "text/plain", base64: "YQ==" }] }],
    ]) {
      await assert.rejects(bridge.invokeCloudWorkspaceRpc(method, args), { code: "CLOUD_SERVICE_REQUIRED" });
    }
    assert.equal(bridge.getSnapshot().workstationState, "selected");
    assert.equal(bridge.getSnapshot().pendingApprovals.length, 1);
  } finally {
    env.restore();
  }
});

test("all-devices default aggregates online computers, serves offline read-only cache, and routes per-item RPCs", async () => {
  const rpcLog = [];
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path, init) => {
      if (path === "/v1/workspace/rpc") {
        const body = JSON.parse(init.body);
        rpcLog.push(body);
        const target = body.args?.targetDeviceId;
        if (body.method === "channel_workspace_bundle") {
          return Response.json({
            ok: true,
            result: {
              activeOrgId: `org_${target}`,
              organizations: [{ id: `org_${target}`, name: target === "mac_1" ? "Home" : "Office" }],
              projects: [{ id: `proj_${target}`, name: `Proj ${target}` }],
              agents: [{ id: `ag_${target}`, name: `Agent ${target}` }],
              channels: [{ id: `ch_${target}`, title: `Chat ${target}` }],
              matters: [{
                task: { id: `task_${target}`, title: `Task on ${target}`, text: "do work", status: "running", updatedAt: target === "mac_1" ? 200 : 100 },
                ownerAgentId: `ag_${target}`,
                collaboratorIds: [],
                matterPhase: "running",
                disposition: "in_progress",
              }],
              approvals: target === "mac_1" ? [{ id: "appr_mac", status: "pending", title: "Run build" }] : [],
              workspaceOffline: false,
            },
          });
        }
        return Response.json({ ok: true, result: { echoedTarget: target, method: body.method } });
      }
      return Response.json({ ok: true });
    },
  });
  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    const laptopOnline = { ...laptop, online: true };
    loadComputers(bridge, [mac, laptopOnline]);
    assert.equal(bridge.getSnapshot().workstationState, "all");
    assert.equal(bridge.getSnapshot().workstation, null);

    // 1. Aggregated bundle merges both online devices & tags source device metadata.
    const aggregated = await bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle");
    assert.equal(aggregated.matters.length, 2);
    assert.equal(aggregated.matters[0].task.id, "task_mac_1");
    assert.equal(aggregated.matters[0].sourceDeviceId, "mac_1");
    assert.equal(aggregated.matters[1].task.id, "task_pc_2");
    assert.equal(aggregated.matters[1].sourceDeviceId, "pc_2");
    assert.equal(bridge.getSnapshot().pendingApprovals.length, 1);

    // 2. Per-item RPC automatically routes to the owning device without manually switching.
    const xray = await bridge.invokeCloudWorkspaceRpc("matter_xray", { taskId: "task_pc_2" });
    assert.equal(xray.echoedTarget, "pc_2");

    // 3. When pc_2 goes offline, aggregated bundle still shows pc_2's cached matters marked offline.
    bridge.handleWsFrame({ type: "presence:update", devices: [mac, { ...laptop, online: false }] });
    const withOfflineCache = await bridge.invokeCloudWorkspaceRpc("channel_workspace_bundle");
    assert.equal(withOfflineCache.matters.length, 2);
    const cachedLaptopMatter = withOfflineCache.matters.find(m => m.task.id === "task_pc_2");
    assert.equal(cachedLaptopMatter?.sourceDeviceOffline, true);
    assert.ok(cachedLaptopMatter?.sourceCachedAt > 0);

    // 4. Switching to a single computer and back to All Devices works cleanly.
    bridge.selectWorkstation("mac_1");
    assert.equal(bridge.getSnapshot().workstationState, "selected");
    bridge.selectWorkstation("__all__");
    assert.equal(bridge.getSnapshot().workstationState, "all");

    // 5. Logout clears local device bundle cache.
    await bridge.logout();
    assert.equal(env.storage.has("keyline:device-bundle-cache:v1:" + webUser.user.id), false);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge coordinates refresh across tabs via navigator.locks, localStorage re-read, and storage events", async () => {
  const prevNavigator = globalThis.navigator;
  let lockTail = Promise.resolve();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async (_name, cb) => {
          const prev = lockTail;
          let release;
          lockTail = prev.then(() => new Promise((r) => { release = r; }));
          await prev;
          try {
            return await cb();
          } finally {
            release();
          }
        },
      },
    },
  });

  let refreshCalls = 0;
  let releaseRefresh;
  const refreshGate = new Promise((r) => { releaseRefresh = r; });
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path, init) => {
      if (String(path) === "/v1/auth/refresh") {
        refreshCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.equal(body.refreshToken, "rt-tab-1");
        await refreshGate;
        return Response.json({
          user: { id: "u-tabs", email: "tabs@keyline.ai", displayName: "Tabs", plan: "beta", region: "cn-hangzhou" },
          tokens: { accessToken: "at-tab-2", refreshToken: "rt-tab-2", expiresAt: Date.now() + 3_600_000 },
        });
      }
      return Response.json({ ok: true, auth: new Headers(init?.headers).get("Authorization") });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u-tabs", email: "tabs@keyline.ai", displayName: "Tabs", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_tabs_1",
      deviceName: "Mac 浏览器",
      accessToken: "at-tab-1",
      refreshToken: "rt-tab-1",
      expiresAt: Date.now() - 5_000,
    }));

    const tabA = new CloudWebBridge();
    const tabB = new CloudWebBridge();

    // Both tabs trigger authedJson concurrently while expired: lock serializes them and Tab B reuses Tab A's rotated token!
    const reqA = tabA.authedJson("/v1/devices");
    const reqB = tabB.authedJson("/v1/devices");
    releaseRefresh();
    const [resA, resB] = await Promise.all([reqA, reqB]);

    assert.equal(refreshCalls, 1, "two tabs sharing localStorage must only rotate once");
    assert.equal(resA.auth, "Bearer at-tab-2");
    assert.equal(resB.auth, "Bearer at-tab-2");
    assert.equal(tabA.getSnapshot().session?.refreshToken, "rt-tab-2");
    assert.equal(tabB.getSnapshot().session?.refreshToken, "rt-tab-2");

    // Storage event updates in-memory session when another tab rotates again.
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      user: { id: "u-tabs", email: "tabs@keyline.ai", displayName: "Tabs", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_tabs_1",
      deviceName: "Mac 浏览器",
      accessToken: "at-tab-3",
      refreshToken: "rt-tab-3",
      expiresAt: Date.now() + 3_600_000,
    }));
    env.dispatchWindowEvent("storage", { key: "keyline_cloud_web_session_v1" });
    assert.equal(tabB.getSnapshot().session?.refreshToken, "rt-tab-3");
  } finally {
    env.restore();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
  }
});

test("CloudWebBridge preserves kickedReason on 4003 / device:kicked and terminal 401 refresh failures", async () => {
  const sockets = [];
  const env = installMockBrowserEnv({
    onCreateSocket: (sock) => {
      sockets.push(sock);
      queueMicrotask(() => {
        if (sock.readyState === 0) sock.triggerOpen();
      });
    },
    fetchImpl: async (path) => {
      if (String(path) === "/v1/auth/refresh") {
        return new Response(JSON.stringify({
          ok: false,
          code: "REFRESH_TOKEN_REUSE",
          message: "检测到登录令牌重放风险，已安全吊销该设备会话，请重新登录。",
        }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return Response.json({ ok: true });
    },
  });

  try {
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(webUser));
    const bridge = new CloudWebBridge();
    bridge.connectRealtime();
    await waitUntil(() => sockets.length === 1 && bridge.getSnapshot().wsStatus === "connected");

    // Remote kick via WS frame must NOT have kickedReason wiped by logout()!
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "device:kicked", reason: "已在 MacBook 端主动下线" }),
    });
    await waitUntil(() => bridge.getSnapshot().session === null);
    assert.equal(bridge.getSnapshot().kickedReason, "已在 MacBook 端主动下线");

    // Terminal 401 refresh error must also surface server message in kickedReason & lastError.
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify({
      ...webUser,
      expiresAt: Date.now() - 10_000,
    }));
    const bridge2 = new CloudWebBridge();
    await assert.rejects(() => bridge2.authedJson("/v1/devices"));
    assert.equal(bridge2.getSnapshot().session, null);
    assert.match(bridge2.getSnapshot().kickedReason ?? "", /重放风险/);
    assert.match(bridge2.getSnapshot().lastError ?? "", /重放风险/);
  } finally {
    env.restore();
  }
});

test("CloudWebBridge discards late refresh responses after logout/account switch and never regresses newer rotated tokens", async () => {
  let releaseRefresh = null;
  let nextRefreshResponse = null;
  const env = installMockBrowserEnv({
    onCreateSocket: () => {},
    fetchImpl: async (path) => {
      if (String(path) === "/v1/auth/refresh") {
        await new Promise((r) => { releaseRefresh = r; });
        return nextRefreshResponse();
      }
      if (String(path) === "/v1/auth/logout") {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
  });

  const bridges = [];
  try {
    // Case 1: User logs out while refresh R1->R2 is in flight -> late 200 R2 MUST NOT resurrect session.
    const sessionA = {
      user: { id: "u-a", email: "a@keyline.ai", displayName: "A", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_race_1",
      deviceName: "Chrome",
      accessToken: "at-a1",
      refreshToken: "rt-a1",
      expiresAt: Date.now() - 5_000,
    };
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(sessionA));
    const bridge1 = new CloudWebBridge();
    bridges.push(bridge1);
    releaseRefresh = null;
    nextRefreshResponse = () => Response.json({
      user: sessionA.user,
      tokens: { accessToken: "at-a2", refreshToken: "rt-a2", expiresAt: Date.now() + 3_600_000 },
    });
    const req1 = bridge1.authedJson("/v1/devices");
    while (!releaseRefresh) await new Promise((r) => setTimeout(r, 5));
    await bridge1.logout();
    releaseRefresh();
    await assert.rejects(() => req1);
    assert.equal(bridge1.getSnapshot().session, null);
    assert.equal(env.storage.has("keyline_cloud_web_session_v1"), false);

    // Case 2: Another tab switches to Account B while A's refresh fails 401 -> MUST NOT wipe B!
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(sessionA));
    const bridge2 = new CloudWebBridge();
    bridges.push(bridge2);
    releaseRefresh = null;
    nextRefreshResponse = () => new Response(JSON.stringify({ ok: false, code: "REFRESH_TOKEN_REUSE", message: "A revoked" }), {
      status: 401, headers: { "content-type": "application/json" },
    });
    const req2 = bridge2.authedJson("/v1/devices");
    while (!releaseRefresh) await new Promise((r) => setTimeout(r, 5));
    const sessionB = {
      user: { id: "u-b", email: "b@keyline.ai", displayName: "B", plan: "beta", region: "cn-hangzhou" },
      deviceId: "web_race_1",
      deviceName: "Chrome",
      accessToken: "at-b1",
      refreshToken: "rt-b1",
      expiresAt: Date.now() + 3_600_000,
    };
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(sessionB));
    releaseRefresh();
    await assert.rejects(() => req2);
    assert.equal(bridge2.getSnapshot().session?.user.id, "u-b");
    assert.equal(JSON.parse(env.storage.get("keyline_cloud_web_session_v1")).user.id, "u-b");

    // Case 3: Another tab already advanced storage to R3 while R1->R2 was in flight -> adopt R3, never regress to R2!
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(sessionA));
    const bridge3 = new CloudWebBridge();
    bridges.push(bridge3);
    releaseRefresh = null;
    nextRefreshResponse = () => Response.json({
      user: sessionA.user,
      tokens: { accessToken: "at-a2", refreshToken: "rt-a2", expiresAt: Date.now() + 3_600_000 },
    });
    const req3 = bridge3.authedJson("/v1/devices");
    while (!releaseRefresh) await new Promise((r) => setTimeout(r, 5));
    const sessionA3 = { ...sessionA, accessToken: "at-a3", refreshToken: "rt-a3", expiresAt: Date.now() + 3_600_000 };
    env.storage.set("keyline_cloud_web_session_v1", JSON.stringify(sessionA3));
    releaseRefresh();
    await req3;
    assert.equal(bridge3.getSnapshot().session?.refreshToken, "rt-a3");
    assert.equal(JSON.parse(env.storage.get("keyline_cloud_web_session_v1")).refreshToken, "rt-a3");
  } finally {
    for (const b of bridges) b.disconnectRealtime();
    env.restore();
  }
});
