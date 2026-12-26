import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentDaemonServer, DAEMON_MANIFEST_FILENAME } from "./daemon-server.ts";
import { assertCallerRoleAllowedForWorkspaceRpc } from "./rpc-acl.ts";

function createLineClient(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      let buffer = "";
      const waiters = [];
      const queue = [];
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        while (true) {
          const idx = buffer.indexOf("\n");
          if (idx < 0) break;
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (waiters.length > 0) {
            waiters.shift()(frame);
          } else {
            queue.push(frame);
          }
        }
      });
      resolve({
        socket,
        send(obj) {
          socket.write(JSON.stringify(obj) + "\n");
        },
        nextFrame(timeoutMs = 3000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error("Timed out waiting for daemon frame")), timeoutMs);
            waiters.push((frame) => {
              clearTimeout(timer);
              res(frame);
            });
          });
        },
        close() {
          socket.destroy();
        },
      });
    });
    socket.on("error", reject);
  });
}

test("AgentDaemonServer TCP loopback mode authenticates hostInfo, enforces callerRole ACL, and routes events", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-daemon-tcp-"));
  let receivedHostInfo = null;
  const server = new AgentDaemonServer({
    dataDir,
    socketPath: "tcp",
    runtimeHash: "test-hash-1234",
    version: "0.4.5",
    handleRpc: async (method, args, meta) => {
      assertCallerRoleAllowedForWorkspaceRpc(meta, method);
      return { ok: true, method, role: meta?.callerRole ?? "host", echo: args?.value ?? null };
    },
    onHostConnected: ({ hostInfo }) => {
      receivedHostInfo = hostInfo ?? null;
    },
  });

  try {
    await server.start();
    const manifest = JSON.parse(readFileSync(join(dataDir, DAEMON_MANIFEST_FILENAME), "utf8"));
    assert.equal(manifest.protocolVersion, 1);
    assert.equal(typeof manifest.port, "number");
    assert.ok(manifest.port > 0 && manifest.port < 65536);
    assert.equal(manifest.socketPath, `tcp://127.0.0.1:${manifest.port}`);
    assert.equal(manifest.runtimeHash, "test-hash-1234");

    // 1. Reject invalid token cleanly
    const badClient = await createLineClient(manifest.port);
    badClient.send({ type: "hello", token: "wrong-token", clientRole: "host" });
    await new Promise((res) => badClient.socket.once("close", res));

    // 2. Valid host handshake with hostInfo
    const client = await createLineClient(manifest.port);
    try {
      client.send({
        type: "hello",
        token: manifest.token,
        clientRole: "host",
        hostInfo: {
          hostApiVersion: 1,
          embeddedVersion: "0.4.5",
          capabilities: ["hot_ui.v1", "win_detached_daemon.v1"],
        },
      });
      const welcome = await client.nextFrame();
      assert.equal(welcome.type, "welcome");
      assert.equal(receivedHostInfo?.hostApiVersion, 1);
      assert.deepEqual(server.getHostInfo()?.capabilities, ["hot_ui.v1", "win_detached_daemon.v1"]);

      // 3. Allowed workspace RPC passes with callerRole propagated
      client.send({
        id: 1,
        method: "workspace_state",
        args: { value: 42 },
        meta: { callerRole: "workspace", callerWindow: "agent-workspace" },
      });
      const res1 = await client.nextFrame();
      assert.equal(res1.id, 1);
      assert.equal(res1.ok, true);
      assert.equal(res1.result.role, "workspace");
      assert.equal(res1.result.echo, 42);

      // 4. Context window blocked from non-context workspace method
      client.send({
        id: 2,
        method: "tools_install",
        args: {},
        meta: { callerRole: "context", callerWindow: "context-card" },
      });
      const res2 = await client.nextFrame();
      assert.equal(res2.id, 2);
      assert.equal(res2.ok, false);
      assert.match(res2.error, /无权调用/);

      // 5. Internal-only RPC blocked for workspace webview
      client.send({
        id: 3,
        method: "daemon_shutdown",
        args: {},
        meta: { callerRole: "workspace", callerWindow: "agent-workspace" },
      });
      const res3 = await client.nextFrame();
      assert.equal(res3.id, 3);
      assert.equal(res3.ok, false);

      // 6. Emitted event preserves generic route directive over TCP
      server.emitEvent(
        "agent:custom-notice",
        { hello: "world" },
        { targets: ["workspace", "launcher"], visibleOnly: true },
      );
      const evt = await client.nextFrame();
      assert.equal(evt.event, "agent:custom-notice");
      assert.deepEqual(evt.payload, { hello: "world" });
      assert.deepEqual(evt.route, { targets: ["workspace", "launcher"], visibleOnly: true });
    } finally {
      client.close();
    }
  } finally {
    await server.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
