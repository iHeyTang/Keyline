import assert from "node:assert/strict";
import test from "node:test";
import { CloudApiError, CloudWebBridge, isTerminalWebRefreshError } from "./cloud-bridge.ts";

function installMockBrowserEnv({ fetchImpl, onCreateSocket }) {
  const storage = new Map();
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

  const mockWindow = {
    location: { protocol: "https:", host: "cloud.test", origin: "https://cloud.test" },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    setTimeout: (fn, delay) => setTimeout(fn, Math.min(delay, 30)),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, delay) => setInterval(fn, delay),
    clearInterval: (id) => clearInterval(id),
    addEventListener: () => {},
  };

  globalThis.window = mockWindow;
  globalThis.fetch = fetchImpl;
  globalThis.WebSocket = MockWebSocket;

  return {
    storage,
    restore() {
      globalThis.window = prevWindow;
      globalThis.fetch = prevFetch;
      globalThis.WebSocket = prevWebSocket;
    },
  };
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
