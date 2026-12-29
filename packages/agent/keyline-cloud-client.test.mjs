import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { evaluatePartnerEngineConsistency } from "./engine-consistency.ts";
import {
  cloudServerNamespace,
  cloudSessionKeychainKey,
  KeylineCloudService,
  normalizeCloudServerUrl,
} from "./keyline-cloud.ts";
import { AgentStore } from "./store.ts";
import { getBackupSyncConfig, runWorkspaceByoSync, updateBackupSyncConfig } from "./workspace-sync.ts";

/**
 * Minimal zero-dependency RFC 6455 text-frame WebSocket + Keyline-Cloud HTTP mock server
 * so Keyline client tests run 100% standalone without depending on external repos.
 */
function createInProcessCloudTestServer() {
  const objectStore = new Map(); // objectKey -> Buffer (must remain empty for personal traffic)
  const devices = new Map(); // deviceId -> device record
  const wsClients = new Map(); // deviceId -> socket
  const pendingRpc = new Map(); // reqId -> { resolve, reject }
  const registeredEmails = new Set();
  const validInviteCode = "BETA-2026";
  let reqSeq = 0;

  function sendWsFrame(socket, opcode, payload) {
    const len = payload.byteLength;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      socket.write(Buffer.concat([header, payload]));
    } catch { /* closed */ }
  }

  function sendWsText(socket, text) {
    sendWsFrame(socket, 0x01, Buffer.from(text, "utf8"));
  }

  function sendWsBinary(socket, buf) {
    sendWsFrame(socket, 0x02, buf);
  }

  function decodeWsFrames(chunk, state) {
    state.buf = Buffer.concat([state.buf, chunk]);
    const messages = [];
    while (state.buf.byteLength >= 2) {
      const b0 = state.buf[0];
      const b1 = state.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (state.buf.byteLength < 4) break;
        payloadLen = state.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (state.buf.byteLength < 10) break;
        payloadLen = Number(state.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (state.buf.byteLength < offset + maskBytes + payloadLen) break;
      const mask = masked ? state.buf.subarray(offset, offset + 4) : null;
      const raw = Buffer.from(state.buf.subarray(offset + maskBytes, offset + maskBytes + payloadLen));
      if (mask) {
        for (let i = 0; i < raw.byteLength; i++) raw[i] ^= mask[i % 4];
      }
      state.buf = state.buf.subarray(offset + maskBytes + payloadLen);
      if (opcode === 0x01) {
        messages.push(raw.toString("utf8"));
      } else if (opcode === 0x08) {
        messages.push(null);
      }
    }
    return messages;
  }

  let baseUrl = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", baseUrl || "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const jsonBody = () => (bodyBuf.byteLength > 0 ? JSON.parse(bodyBuf.toString("utf8")) : {});
    const sendJson = (code, data) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "PUT" && url.pathname.startsWith("/v1/storage/local/")) {
      const key = decodeURIComponent(url.pathname.slice("/v1/storage/local/".length));
      objectStore.set(key, bodyBuf);
      return sendJson(200, { ok: true, objectKey: key });
    }
    if (req.method === "GET" && url.pathname.startsWith("/v1/storage/local/")) {
      const key = decodeURIComponent(url.pathname.slice("/v1/storage/local/".length));
      const data = objectStore.get(key);
      if (!data) return sendJson(404, { ok: false });
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(data);
    }

    if (req.method === "GET" && url.pathname === "/v1/meta/region") {
      return sendJson(200, {
        ok: true,
        region: "cn-hangzhou",
        apiBaseUrl: baseUrl,
        wsUrl: `${baseUrl.replace(/^http/, "ws")}/v1/ws`,
        storageEndpoint: `${baseUrl}/v1/storage/local`,
        registrationPolicy: {
          allowPublicRegistration: true,
          inviteCodeRequired: true,
          emailAllowlistActive: false,
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/v1/auth/oauth/providers") {
      return sendJson(200, { ok: true, providers: [{ provider: "github", configured: false }] });
    }
    if (req.method === "POST" && url.pathname === "/v1/auth/email/code") {
      const b = jsonBody();
      const email = String(b.email || "").trim().toLowerCase();
      const invite = typeof b.inviteCode === "string" ? b.inviteCode.trim() : "";
      const isNewUser = !registeredEmails.has(email);
      if (isNewUser) {
        if (!invite) {
          return sendJson(403, {
            ok: false,
            code: "INVITE_CODE_REQUIRED",
            inviteCodeRequired: true,
            isNewUser: true,
            message: "该邮箱尚未注册，请填写内测邀请码后再发送验证码。",
          });
        }
        if (invite !== validInviteCode) {
          return sendJson(403, {
            ok: false,
            code: "INVITE_CODE_INVALID",
            inviteCodeRequired: true,
            isNewUser: true,
            message: "内测邀请码无效，请核对后重试。",
          });
        }
      }
      return sendJson(200, { ok: true, sent: true, expiresInSeconds: 600, isNewUser, devCode: "123456" });
    }
    if (req.method === "POST" && url.pathname === "/v1/auth/email/verify") {
      const b = jsonBody();
      const email = String(b.email || "user@keyline.ai").trim().toLowerCase();
      const invite = typeof b.inviteCode === "string" ? b.inviteCode.trim() : "";
      const isNewUser = !registeredEmails.has(email);
      if (isNewUser) {
        if (!invite) {
          return sendJson(403, {
            ok: false,
            code: "INVITE_CODE_REQUIRED",
            message: "该邮箱尚未注册，请填写内测邀请码后完成注册。",
          });
        }
        if (invite !== validInviteCode) {
          return sendJson(403, {
            ok: false,
            code: "INVITE_CODE_INVALID",
            message: "内测邀请码无效，请核对后重试。",
          });
        }
        registeredEmails.add(email);
      }
      const devId = b.device?.deviceId || "dev-unknown";
      const dev = {
        deviceId: devId,
        name: b.device?.deviceName || devId,
        platform: b.device?.platform || "darwin",
        arch: b.device?.arch || "arm64",
        appVersion: b.device?.appVersion || "0.4.0",
        capabilities: b.device?.capabilities || {},
        online: wsClients.has(devId),
        lastSeenAt: Date.now(),
      };
      devices.set(devId, dev);
      return sendJson(200, {
        ok: true,
        isNewUser,
        user: {
          id: "usr-1",
          email,
          displayName: "Keyline User",
          plan: "beta",
          region: "cn-hangzhou",
        },
        device: { deviceId: devId, name: dev.name, platform: dev.platform, arch: dev.arch },
        tokens: {
          accessToken: `tok:${devId}`,
          refreshToken: `klr:${devId}`,
          expiresAt: Date.now() + 900_000,
          tokenType: "Bearer",
        },
        regionRouting: {
          region: "cn-hangzhou",
          apiBaseUrl: baseUrl,
          wsUrl: `${baseUrl.replace(/^http/, "ws")}/v1/ws`,
          storageEndpoint: `${baseUrl}/v1/storage/local`,
        },
      });
    }

    const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const callerDeviceId = auth.startsWith("tok:") ? auth.slice(4) : "";
    if (!callerDeviceId) {
      return sendJson(401, { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/v1/auth/me") {
      return sendJson(200, {
        ok: true,
        user: { id: "usr-1", email: "user@keyline.ai", displayName: "Keyline User", plan: "beta", region: "cn-hangzhou", latestSyncSeq: latestSeq },
        regionRouting: { region: "cn-hangzhou", apiBaseUrl: baseUrl, wsUrl: `${baseUrl.replace(/^http/, "ws")}/v1/ws`, storageEndpoint: `${baseUrl}/v1/storage/local` },
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/auth/logout") {
      return sendJson(200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/v1/devices") {
      return sendJson(200, {
        ok: true,
        devices: [...devices.values()].map((d) => ({ ...d, isCurrentDevice: d.deviceId === callerDeviceId })),
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/devices/register") {
      const b = jsonBody();
      const prev = devices.get(b.deviceId) || {};
      const next = { ...prev, ...b, online: wsClients.has(b.deviceId), lastSeenAt: Date.now() };
      devices.set(b.deviceId, next);
      return sendJson(200, { ok: true, device: next });
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/devices/")) {
      const targetId = decodeURIComponent(url.pathname.slice("/v1/devices/".length));
      devices.delete(targetId);
      const sock = wsClients.get(targetId);
      if (sock) {
        sendWsText(sock, JSON.stringify({ type: "device:kicked", deviceId: targetId, reason: "设备已被踢出" }));
        sock.end();
        wsClients.delete(targetId);
      }
      return sendJson(200, { ok: true, kicked: true, deviceId: targetId });
    }
    if (req.method === "POST" && url.pathname === "/v1/workspace/attachment-chunk") {
      const targetDeviceId = String(req.headers["x-keyline-target-device"] || "");
      const uploadId = String(req.headers["x-keyline-upload-id"] || "");
      const offset = Number(req.headers["x-keyline-offset"]);
      const total = Number(req.headers["x-keyline-total"]);
      const filename = decodeURIComponent(String(req.headers["x-keyline-filename"] || "attachment.bin"));
      const mimeType = String(req.headers["x-keyline-mime"] || "application/octet-stream");
      const targetSock = wsClients.get(targetDeviceId);
      if (!targetSock) return sendJson(409, { ok: false, code: "WORKSTATION_OFFLINE", message: "offline" });
      const reqId = `up-${++reqSeq}`;
      const header = JSON.stringify({ reqId, uploadId, offset, total, filename, mimeType });
      const frame = Buffer.concat([Buffer.from("KLU1\n"), Buffer.from(header), Buffer.from("\n"), bodyBuf]);
      const reply = await new Promise((resolve, reject) => {
        pendingRpc.set(reqId, { resolve, reject });
        sendWsBinary(targetSock, frame);
      });
      if (!reply.ok) return sendJson(502, { ok: false, message: reply.error || "upload failed" });
      return sendJson(200, { ok: true, ...reply.result });
    }
    sendJson(404, { ok: false });
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url || "/", baseUrl || "http://127.0.0.1");
    const token = url.searchParams.get("token") || "";
    const devId = token.startsWith("tok:") ? token.slice(4) : "";
    const key = req.headers["sec-websocket-key"];
    if (!devId || !key) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsClients.set(devId, socket);
    const dev = devices.get(devId);
    if (dev) dev.online = true;

    const allDevs = [...devices.values()];
    sendWsText(socket, JSON.stringify({
      type: "welcome",
      userId: "usr-1",
      deviceId: devId,
      region: "cn-hangzhou",
      devices: allDevs,
      capabilities: ["workspace_device.v1", "workspace_attachment_stream.v1", "zero_retention.v1", "plugin_webhooks.v2"],
    }));
    for (const [peerId, peerSock] of wsClients.entries()) {
      if (peerId !== devId) {
        sendWsText(peerSock, JSON.stringify({ type: "presence:update", device: dev, devices: allDevs }));
      }
    }

    const frameState = { buf: Buffer.alloc(0) };
    socket.on("data", (chunk) => {
      for (const text of decodeWsFrames(chunk, frameState)) {
        if (text === null) {
          socket.end();
          return;
        }
        const msg = JSON.parse(text);
        if (msg.type === "presence:heartbeat") {
          const cur = devices.get(devId);
          if (cur && msg.capabilities) cur.capabilities = msg.capabilities;
          sendWsText(socket, JSON.stringify({ type: "pong", ts: Date.now() }));
          const list = [...devices.values()];
          for (const [peerId, peerSock] of wsClients.entries()) {
            if (peerId !== devId) sendWsText(peerSock, JSON.stringify({ type: "presence:update", device: cur, devices: list }));
          }
        } else if (msg.type === "rpc:response") {
          const pending = pendingRpc.get(msg.reqId);
          if (pending) {
            pendingRpc.delete(msg.reqId);
            pending.resolve(msg);
          }
        } else if (msg.type === "approval:request") {
          const cur = devices.get(devId);
          for (const [peerId, peerSock] of wsClients.entries()) {
            if (peerId !== devId) {
              sendWsText(peerSock, JSON.stringify({
                ...msg,
                requestDeviceId: devId,
                requestDeviceName: cur?.name || devId,
                status: "pending",
              }));
            }
          }
        } else if (msg.type === "approval:resolve") {
          const cur = devices.get(devId);
          const targetSock = msg.targetDeviceId ? wsClients.get(msg.targetDeviceId) : null;
          if (targetSock) {
            sendWsText(targetSock, JSON.stringify({
              ...msg,
              responderDeviceId: devId,
              responderDeviceName: cur?.name || devId,
              resolvedAt: Date.now(),
            }));
          }
          for (const peerSock of wsClients.values()) {
            sendWsText(peerSock, JSON.stringify({
              type: "approval:resolved",
              approvalId: msg.approvalId,
              status: msg.status,
              responderDeviceId: devId,
            }));
          }
        }
      }
    });
    socket.on("close", () => {
      if (wsClients.get(devId) === socket) wsClients.delete(devId);
      const cur = devices.get(devId);
      if (cur) cur.online = false;
    });
  });

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      return { baseUrl, objectStore };
    },
    async close() {
      for (const s of wsClients.values()) s.destroy();
      wsClients.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createMockHost(keychain) {
  return async (method, args) => {
    if (method === "connector.secret_set") {
      keychain.set(args.key, args.value);
      return { ok: true };
    }
    if (method === "connector.secret_get") {
      return { value: keychain.get(args.key) ?? null };
    }
    if (method === "connector.secret_delete") {
      keychain.delete(args.key);
      return { deleted: true };
    }
    return { output: null };
  };
}

test("Keyline Cloud URL normalization and per-server Keychain namespace isolation", () => {
  assert.equal(normalizeCloudServerUrl("https://keyline.example.com/"), "https://keyline.example.com");
  assert.equal(normalizeCloudServerUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.throws(() => normalizeCloudServerUrl("ftp://invalid.host"));

  assert.equal(normalizeCloudServerUrl(""), "https://keyline.iheytang.com");
  const nsOfficial = cloudServerNamespace("https://keyline.iheytang.com");
  const nsLocal = cloudServerNamespace("http://127.0.0.1:8787");
  assert.notEqual(nsOfficial, nsLocal);
  assert.match(cloudSessionKeychainKey("https://keyline.iheytang.com"), /^sync:cloud:session:[a-f0-9]{12}$/);
});

test("Engine consistency guardrail blocks silent downgrade and recommends online peer workstation", () => {
  const agent = {
    id: "agent:coder",
    name: "后端专家",
    runtimeProviderId: "runtime:claude",
    fallbackRuntimeProviderIds: [],
  };
  const localProviders = [
    { id: "runtime:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", available: true, config: {}, createdAt: 1, updatedAt: 1 },
    { id: "runtime:claude", name: "Claude Code", preset: "claude", kind: "cli_process", available: false, config: {}, createdAt: 1, updatedAt: 1 },
  ];
  const remoteDevices = [
    {
      deviceId: "dev-office",
      name: "公司 Mac Studio",
      platform: "darwin",
      arch: "arm64",
      appVersion: "0.4.0",
      online: true,
      lastSeenAt: Date.now(),
      isCurrentDevice: false,
      capabilities: {
        engines: [{ id: "runtime:claude", name: "Claude Code", preset: "claude", kind: "cli_process", available: true }],
      },
    },
  ];

  const report = evaluatePartnerEngineConsistency({ agent, localProviders, remoteDevices });
  assert.equal(report.status, "missing_remote_available");
  assert.equal(report.silentDowngradeBlocked, true);
  assert.equal(report.matchingRemoteDevices.length, 1);
  assert.equal(report.matchingRemoteDevices[0].deviceId, "dev-office");
  assert.equal(report.localAlternatives[0].id, "runtime:codex");

  const offlineReport = evaluatePartnerEngineConsistency({ agent, localProviders, remoteDevices: [] });
  assert.equal(offlineReport.status, "missing_local_only");
  assert.equal(offlineReport.silentDowngradeBlocked, true);
  assert.equal(offlineReport.canInstallLocally, true);
});

test("Two Keyline AgentEngines store tokens in Keychain only, exchange remote approvals, stream KLU1 attachments with zero server retention, and preserve declared runtimes via BYO sync", async () => {
  const srv = createInProcessCloudTestServer();
  const dirA = mkdtempSync(join(tmpdir(), "keyline-cloud-client-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "keyline-cloud-client-b-"));
  const byoDir = mkdtempSync(join(tmpdir(), "keyline-cloud-byo-"));
  const keychainA = new Map();
  const keychainB = new Map();
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);
  const engineA = new AgentEngine(storeA, createMockHost(keychainA), () => {});
  const engineB = new AgentEngine(storeB, createMockHost(keychainB), () => {});

  try {
    const { baseUrl, objectStore } = await srv.start();

    // Seed Device A with Claude runtime + partner + large >140KB memory note
    const orgA = storeA.workspace.upsertOrganization({ name: "官方云协同组织" });
    const claudeA = storeA.workspace.upsertProvider({
      id: "runtime:claude",
      name: "Claude Code",
      kind: "cli_process",
      command: "claude",
      preset: "claude",
      available: true,
    });
    const partnerA = storeA.workspace.upsertAgent({
      orgId: orgA.id,
      name: "主力架构师",
      runtimeProviderId: claudeA.id,
      systemPrompt: "你是资深架构师。",
    });
    storeA.memoryUpdate("global", "large_cloud_doc", "K".repeat(150_000), "owner");

    updateBackupSyncConfig(storeA, { deviceName: "公司 Mac Studio", autoSyncEnabled: false });
    updateBackupSyncConfig(storeB, { deviceName: "随身 MacBook Air", autoSyncEnabled: false });

    // 1. Device A (new unregistered user):
    const codeAMissingInvite = await engineA.handle("cloud_auth_send_code", { email: "user@keyline.ai", serverUrl: baseUrl });
    assert.equal(codeAMissingInvite.sent, false);
    assert.equal(codeAMissingInvite.isNewUser, true);
    assert.equal(codeAMissingInvite.inviteCodeRequired, true);
    assert.equal(codeAMissingInvite.inviteCodeInvalid, false);

    const codeABadInvite = await engineA.handle("cloud_auth_send_code", {
      email: "user@keyline.ai",
      inviteCode: "WRONG-CODE",
      serverUrl: baseUrl,
    });
    assert.equal(codeABadInvite.sent, false);
    assert.equal(codeABadInvite.inviteCodeRequired, true);
    assert.equal(codeABadInvite.inviteCodeInvalid, true);

    const codeA = await engineA.handle("cloud_auth_send_code", {
      email: "user@keyline.ai",
      inviteCode: "BETA-2026",
      serverUrl: baseUrl,
    });
    assert.equal(codeA.sent, true);
    assert.equal(codeA.isNewUser, true);
    assert.equal(codeA.devCode, "123456");
    const statusA = await engineA.handle("cloud_auth_verify_code", {
      email: "user@keyline.ai",
      code: codeA.devCode,
      inviteCode: "BETA-2026",
      serverUrl: baseUrl,
    });
    assert.equal(statusA.signedIn, true);
    assert.equal(statusA.regionRouting.region, "cn-hangzhou");

    // Verify tokens live ONLY in OS Keychain and NEVER in SQLite!
    const kcKey = cloudSessionKeychainKey(baseUrl);
    assert.ok(keychainA.get(kcKey), "session tokens must be stored in OS Keychain");
    const rawState = JSON.stringify(storeA.workspace.getWorkspaceSettingJson("keyline_cloud_state_v1"));
    assert.equal(rawState.includes("klr:"), false, "refresh token must never be persisted in SQLite");

    // 2. Device B signs in as existing user via Email OTP directly WITHOUT inviteCode
    const codeB = await engineB.handle("cloud_auth_send_code", {
      email: "user@keyline.ai",
      serverUrl: baseUrl,
    });
    assert.equal(codeB.sent, true);
    assert.equal(codeB.isNewUser, false);
    assert.equal(codeB.inviteCodeRequired, false);
    const statusB = await engineB.handle("cloud_auth_verify_code", {
      email: "user@keyline.ai",
      code: codeB.devCode,
      serverUrl: baseUrl,
    });
    assert.equal(statusB.signedIn, true);
    await new Promise((r) => setTimeout(r, 120));

    // 3. Legacy keyline_cloud provider coerces to none; BYO folder sync transfers workspace between A and B
    await engineA.handle("workspace_sync_config_update", { config: { provider: "keyline_cloud" } });
    assert.equal((await engineA.handle("workspace_sync_config_get", {})).provider, "none");

    await engineA.handle("workspace_sync_config_update", { config: { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: byoDir } });
    await engineB.handle("workspace_sync_config_update", { config: { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: byoDir } });

    const pushA = await engineA.handle("workspace_sync_run", { action: "push" });
    assert.equal(pushA.ok, true);
    assert.ok(pushA.pushed);

    const pullB = await engineB.handle("workspace_sync_run", { action: "pull" });
    assert.equal(pullB.ok, true);
    assert.equal(pullB.pulled, true);
    assert.ok(storeB.memory.list().some((m) => m.key === "large_cloud_doc" && m.value.length === 150_000));

    // 4. Verify Declare Globally, Resolve Locally: Device B preserved partner's `runtime:claude` binding as unavailable placeholder
    const syncedPartnerB = storeB.workspace.listAgents(true).find((a) => a.name === "主力架构师");
    assert.ok(syncedPartnerB);
    assert.equal(syncedPartnerB.runtimeProviderId, "runtime:claude");

    await engineB.handle("cloud_devices_refresh", {});
    const consistencyB = await engineB.handle("cloud_engine_consistency", { agentId: syncedPartnerB.id });
    assert.equal(consistencyB.status, "missing_remote_available");
    assert.equal(consistencyB.silentDowngradeBlocked, true);
    assert.equal(consistencyB.matchingRemoteDevices[0].deviceName, "公司 Mac Studio");

    // 5. Cross-Device Approval Bridge: A creates pending approval -> B sees it -> B approves remotely -> A resolves it!
    const apprA = storeA.workspace.createApproval({
      channelId: "channel:general",
      agentId: partnerA.id,
      actionKind: "destructive_command",
      title: "清理旧容器镜像",
      summary: "将在公司 Mac Studio 执行 docker image prune",
      options: [{ id: "allow_once", label: "允许本次", tone: "primary" }],
    });
    engineA.cloudService.broadcastApprovalRequest({
      approvalId: apprA.id,
      channelId: apprA.channelId,
      agentId: apprA.agentId,
      agentName: partnerA.name,
      actionKind: apprA.actionKind,
      title: apprA.title,
      summary: apprA.summary,
      options: apprA.options,
      createdAt: apprA.createdAt,
    });
    await new Promise((r) => setTimeout(r, 120));
    const stBWithAppr = await engineB.handle("cloud_status_get", {});
    assert.ok(stBWithAppr.remotePendingApprovals.some((a) => a.approvalId === apprA.id));

    await engineB.handle("cloud_approval_resolve", {
      approvalId: apprA.id,
      targetDeviceId: getBackupSyncConfig(storeA).deviceId,
      status: "approved",
      chosenOptionId: "allow_once",
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(storeA.workspace.getApproval(apprA.id).status, "approved");

    // 6. Zero-retention KLU1 chunked attachment stream from B -> online A (server objectStore remains completely empty!)
    const fakePdf = Buffer.from("%PDF-1.4 keyline-zero-retention-stream-" + "Z".repeat(600_000), "utf8");
    const uploadedRef = await engineB.cloudService.uploadRelayAttachment({
      targetDeviceId: getBackupSyncConfig(storeA).deviceId,
      filename: "spec.pdf",
      mimeType: "application/pdf",
      data: fakePdf,
    });
    assert.ok(uploadedRef.stagedAttachmentId.startsWith("stg_"));
    assert.equal(objectStore.size, 0, "server objectStore must store zero personal attachment bytes");
    const stagedOnA = engineA.cloudService.consumeStagedAttachment(uploadedRef.stagedAttachmentId);
    assert.equal(readFileSync(stagedOnA.localPath, "utf8"), fakePdf.toString("utf8"));

    // 7. Kick Device A from Device B -> Device A's Keychain session is cleared cleanly
    await engineB.handle("cloud_device_kick", { deviceId: getBackupSyncConfig(storeA).deviceId });
    await new Promise((r) => setTimeout(r, 120));
    const stAAfterKick = await engineA.handle("cloud_status_get", { refreshMeta: true });
    assert.equal(stAAfterKick.signedIn, false);
    assert.equal(keychainA.get(kcKey), undefined);
    assert.equal(stAAfterKick.registrationPolicy?.inviteCodeRequired, true);

    // 8. Re-signing in as an existing user via OTP after kick restores Keychain without requiring inviteCode
    const reloginOtp = await engineA.handle("cloud_auth_send_code", {
      email: "user@keyline.ai",
      serverUrl: baseUrl,
    });
    assert.equal(reloginOtp.sent, true);
    assert.equal(reloginOtp.isNewUser, false);
    assert.equal(reloginOtp.devCode, "123456");
    const reloginStatus = await engineA.handle("cloud_auth_verify_code", {
      email: "user@keyline.ai",
      code: reloginOtp.devCode,
      serverUrl: baseUrl,
    });
    assert.equal(reloginStatus.signedIn, true);
    assert.ok(keychainA.get(kcKey), "Keychain token must be restored after OTP re-login");
  } finally {
    engineA.close();
    engineB.close();
    storeA.close();
    storeB.close();
    await srv.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(byoDir, { recursive: true, force: true });
  }
});

test("device remarks require capability support, preserve identity and presence, and clear independently", async t => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-device-remark-"));
  const store = new AgentStore(dir);
  const serverUrl = "https://cloud.test";
  const user = { id: "user-1", email: "user@example.invalid" };
  const deviceId = getBackupSyncConfig(store).deviceId;
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { user, serverUrl });
  const session = JSON.stringify({
    deviceId, serverUrl, userId: user.id, expiresAt: Date.now() + 600000,
    accessToken: "test-access", refreshToken: "test-refresh",
  });
  let capabilities = [];
  const devices = [
    { deviceId, name: "Mac Studio", isCurrentDevice: true, online: true },
    { deviceId: "peer/pc", name: "Mac Studio", online: false },
  ];
  const requests = [];
  let lastStatus;
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const service = new KeylineCloudService({
    store,
    secrets: { get: async () => session, set: async () => {}, delete: async () => {} },
    callbacks: { onStateChanged: status => { lastStatus = status; } },
    fetchImpl: async (url, init) => {
      if (url === serverUrl + "/v1/meta/region") return Response.json({ ok: true, capabilities });
      if (url === serverUrl + "/v1/auth/oauth/providers") return Response.json({ ok: true, providers: [] });
      if (url === serverUrl + "/v1/devices") return Response.json({ ok: true, devices });
      assert.equal(init.method, "PATCH");
      assert.equal(init.headers["x-keyline-client-kind"], "desktop");
      const body = JSON.parse(init.body);
      requests.push([url, body]);
      const id = decodeURIComponent(url.split("/").pop());
      const device = devices.find(d => d.deviceId === id);
      if (body.remark !== "ignored") device.remark = body.remark || undefined;
      return Response.json({ ok: true, device: { deviceId: id, remark: device.remark } });
    },
  });
  t.after(() => {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await service.refreshDevices();
  assert.equal(lastStatus.supportsDeviceRemarks, false);
  assert.equal(lastStatus.supportsPersonalSharing, false);
  await assert.rejects(service.setDeviceRemark(deviceId, "家中"), /不支持设备备注/);
  capabilities = ["device_remark.v1", "personal_sharing.v1"];
  for (const invalid of [null, "x".repeat(33), "a\nb"]) {
    await assert.rejects(service.setDeviceRemark(deviceId, invalid), /32/);
  }
  assert.equal(requests.length, 0);
  await service.setDeviceRemark(deviceId, " 家中 ");
  await service.setDeviceRemark("peer/pc", "公司");
  assert.equal(lastStatus.supportsDeviceRemarks, true);
  assert.equal(lastStatus.supportsPersonalSharing, true);
  assert.deepEqual(requests, [
    [serverUrl + "/v1/devices/" + deviceId, { remark: "家中" }],
    [serverUrl + "/v1/devices/peer%2Fpc", { remark: "公司" }],
  ]);
  assert.deepEqual(lastStatus.devices, devices);
  await assert.rejects(service.setDeviceRemark(deviceId, "ignored"), /未保存/);
  assert.equal(lastStatus.devices[0].remark, "家中");
  await service.setDeviceRemark(deviceId, "  ");
  assert.equal(lastStatus.devices[0].remark, undefined);
  assert.equal(lastStatus.devices[1].remark, "公司");
  assert.equal(lastStatus.devices[0].name, "Mac Studio");
  assert.equal(lastStatus.devices[0].isCurrentDevice, true);
});

test("sendEmailCode translates legacy INVITE_CODE_REQUIRED responses for both missing and wrong invite codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-legacy-invite-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const hasInvite = Boolean(body.inviteCode && String(body.inviteCode).trim());
      return new Response(
        JSON.stringify({
          ok: false,
          code: "INVITE_CODE_REQUIRED",
          message: hasInvite
            ? "内测邀请码无效，请核对后重试。"
            : "当前处于内测阶段，新用户注册需要填写有效邀请码。",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    },
  });

  try {
    const missingRes = await service.sendEmailCode({
      email: "newcomer@example.com",
      serverUrl: "https://legacy.keyline.test",
    });
    assert.equal(missingRes.sent, false);
    assert.equal(missingRes.inviteCodeRequired, true);
    assert.equal(missingRes.inviteCodeInvalid, false);
    assert.equal(missingRes.isNewUser, true);

    const invalidRes = await service.sendEmailCode({
      email: "newcomer@example.com",
      inviteCode: "BAD-CODE",
      serverUrl: "https://legacy.keyline.test",
    });
    assert.equal(invalidRes.sent, false);
    assert.equal(invalidRes.inviteCodeRequired, true);
    assert.equal(invalidRes.inviteCodeInvalid, true);
    assert.equal(invalidRes.isNewUser, true);
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDeviceCapabilitiesSnapshot reports active partners and direct channels for Web/PWA workstation targeting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-cap-agents-"));
  const store = new AgentStore(dir);
  const { buildDeviceCapabilitiesSnapshot } = await import("./keyline-cloud.ts");
  const { seedTestTeam } = await import("./test-team-fixture.mjs");
  try {
    seedTestTeam(store.workspace);
    const snap = buildDeviceCapabilitiesSnapshot(store);
    assert.equal(snap.supportsWorkstation, true);
    assert.equal(snap.supportsRpcTunnel, true);
    assert.ok(Array.isArray(snap.agents) && snap.agents.length > 0, "expected active partners in device capabilities");
    const first = snap.agents[0];
    assert.ok(first.id && first.name && first.slug);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService handles rpc:request with direct/chunked rpc:response and watcher-gated rpc:event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-rpc-tunnel-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const sentFrames = [];
  const service = new KeylineCloudService({
    store,
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    callbacks: {
      onRpcRequest: async ({ method, args }) => {
        if (method === "small_ping") return { pong: args.value };
        if (method === "big_snapshot") return { text: "中".repeat(45_000) };
        throw new Error(`blocked:${method}`);
      },
    },
  });

  try {
    // Inject a minimal live socket stub to test framing, chunking, and watcher gating deterministically
    service.ws = {
      readyState: 1,
      send: (raw) => sentFrames.push(JSON.parse(raw)),
      close: () => {},
    };

    // Initially no watchers -> publishTunnelEvent sends nothing
    assert.equal(service.hasRpcWatchers(), false);
    service.publishTunnelEvent("agent-delta", { runId: "r0", delta: "ignored" });
    assert.equal(sentFrames.length, 0);

    // Watcher subscribes -> publishTunnelEvent delivers
    await service.handleWsMessage(JSON.stringify({ type: "rpc:watchers", count: 1 }));
    assert.equal(service.hasRpcWatchers(), true);
    service.publishTunnelEvent("agent-delta", { runId: "r1", delta: "hello" });
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].type, "rpc:event");
    assert.equal(sentFrames[0].event, "agent-delta");

    // Small RPC response -> single rpc:response frame
    sentFrames.length = 0;
    await service.handleWsMessage(JSON.stringify({
      type: "rpc:request",
      reqId: "req_small",
      sourceDeviceId: "web_1",
      sourceDeviceName: "Chrome",
      method: "small_ping",
      args: { value: 42 },
    }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].type, "rpc:response");
    assert.equal(sentFrames[0].ok, true);
    assert.deepEqual(sentFrames[0].result, { pong: 42 });

    // Large CJK RPC response (~135KB UTF-8) -> transparently chunked into <= 96KB UTF-8 frames
    sentFrames.length = 0;
    await service.handleWsMessage(JSON.stringify({
      type: "rpc:request",
      reqId: "req_big",
      sourceDeviceId: "web_1",
      sourceDeviceName: "Chrome",
      method: "big_snapshot",
      args: {},
    }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sentFrames.length >= 2, `expected multiple chunks, got ${sentFrames.length}`);
    assert.ok(sentFrames.every((f) => f.type === "rpc:chunk" && f.kind === "rpc:response" && f.reqId === "req_big"));
    assert.ok(sentFrames.every((f) => Buffer.byteLength(JSON.stringify(f), "utf8") < 120_000));
    const reassembled = JSON.parse(sentFrames.map((f) => f.data).join(""));
    assert.equal(reassembled.ok, true);
    assert.equal(reassembled.result.text.length, 45_000);
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function createControlledFakeWebSocketClass(onCreate) {
  return class ControlledFakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      super();
      this.url = String(url);
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      onCreate(this);
    }

    send(data) {
      if (this.readyState !== 1) throw new Error("Socket not open");
      this.sent.push(String(data));
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.closedWith = { code, reason };
      this.readyState = 3;
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      this.dispatchEvent(ev);
    }

    triggerOpen() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }

    triggerMessage(obj) {
      const ev = new MessageEvent("message", {
        data: typeof obj === "string" ? obj : JSON.stringify(obj),
      });
      this.dispatchEvent(ev);
    }

    triggerClose(code = 1006, reason = "") {
      this.readyState = 3;
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      this.dispatchEvent(ev);
    }
  };
}

async function waitUntil(predicate, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

test("KeylineCloudService keeps reconnecting when refresh fails transiently during cloud restart (502/network)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-reconnect-refresh-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  const sockets = [];
  let refreshCalls = 0;
  let stateConnectedCount = 0;

  const FakeWs = createControlledFakeWebSocketClass((sock) => {
    sockets.push(sock);
    queueMicrotask(() => {
      if (sock.readyState === 0) {
        sock.triggerOpen();
        sock.triggerMessage({ type: "welcome", devices: [] });
      }
    });
  });

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    callbacks: {
      onStateChanged: (status) => {
        if (status.wsStatus === "connected") stateConnectedCount += 1;
      },
    },
    webSocketCtor: FakeWs,
    wsReconnectDelaysMs: [20, 20, 20],
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-v1", refreshToken: "ref-v1", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/v1/devices")) {
        return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return new Response("502 Bad Gateway", { status: 502 });
        }
        if (refreshCalls === 2) {
          throw new TypeError("fetch failed");
        }
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-v2", refreshToken: "ref-v2", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: "https://cloud.test" });
    await waitUntil(() => service.getStatusSnapshot().wsStatus === "connected" && sockets.length === 1);
    assert.ok(stateConnectedCount >= 1);
    assert.ok(sockets[0].url.includes("protocolVersion=2"));

    // Simulate >15 minutes uptime so access token is expired when the cloud server restarts
    service.cachedTokens.expiresAt = Date.now() - 10_000;

    // Cloud restarts and drops the active WS connection
    sockets[0].triggerClose(1001, "Server shutting down");

    // Must survive the 502 + network error during refresh and reconnect automatically on attempt 3
    await waitUntil(() => sockets.length === 2 && service.getStatusSnapshot().wsStatus === "connected");
    assert.equal(refreshCalls, 3);
    assert.equal(service.isSignedIn(), true);
    assert.ok(sockets[1].url.includes("token=tok-v2"), `expected refreshed token in WS URL, got ${sockets[1].url}`);
    assert.ok(sockets[1].url.includes("protocolVersion=2"));
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService detects half-open zombie socket via pong timeout and reconnects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-pong-timeout-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  const sockets = [];

  const FakeWs = createControlledFakeWebSocketClass((sock) => {
    const idx = sockets.length;
    sockets.push(sock);
    queueMicrotask(() => {
      if (sock.readyState !== 0) return;
      sock.triggerOpen();
      if (idx === 0) {
        // Socket 0 goes silently dead: never sends welcome or pong!
        return;
      }
      // Socket 1 is healthy and replies to heartbeats with pong
      sock.triggerMessage({ type: "welcome", devices: [], latestSyncSeq: 1 });
      const origSend = sock.send.bind(sock);
      sock.send = (raw) => {
        origSend(raw);
        const frame = JSON.parse(raw);
        if (frame.type === "presence:heartbeat") {
          sock.triggerMessage({ type: "pong", ts: Date.now() });
        }
      };
    });
  });

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    webSocketCtor: FakeWs,
    wsReconnectDelaysMs: [20, 20],
    wsHeartbeatIntervalMs: 35,
    wsPongTimeoutMs: 90,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-live", refreshToken: "ref-live", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: "https://cloud.test" });
    await waitUntil(() => sockets.length >= 2 && service.getStatusSnapshot().wsStatus === "connected", 2500);
    assert.equal(sockets[0].closedWith?.code, 4000);
    // Socket 1 stays healthy across multiple heartbeat intervals because it receives pongs
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sockets.length, 2);
    assert.equal(service.getStatusSnapshot().wsStatus, "connected");
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService forces token refresh after repeated WS handshake rejections and handles stale socket close safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-handshake-refresh-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  const sockets = [];
  let refreshCalls = 0;

  const FakeWs = createControlledFakeWebSocketClass((sock) => {
    sockets.push(sock);
    queueMicrotask(() => {
      if (sock.readyState !== 0) return;
      if (sock.url.includes("token=tok-stale")) {
        // Reject stale token before open (simulating 401 handshake rejection)
        sock.triggerClose(1006, "");
        return;
      }
      sock.triggerOpen();
      sock.triggerMessage({ type: "welcome", devices: [], latestSyncSeq: 1 });
    });
  });

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    webSocketCtor: FakeWs,
    wsReconnectDelaysMs: [15, 15, 15],
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          // Local expiresAt looks valid (clock skew), yet server rejects tok-stale on WS upgrade
          tokens: { accessToken: "tok-stale", refreshToken: "ref-1", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshCalls += 1;
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-fresh", refreshToken: "ref-2", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: "https://cloud.test" });
    await waitUntil(() => service.getStatusSnapshot().wsStatus === "connected", 2500);
    assert.equal(refreshCalls, 1);
    assert.equal(sockets.length, 3);
    assert.ok(sockets[2].url.includes("token=tok-fresh"));

    // Late close event from an already-superseded socket must not disrupt the live connection
    sockets[0].triggerClose(1006, "late close");
    assert.equal(service.getStatusSnapshot().wsStatus, "connected");
    assert.equal(service.ws, sockets[2]);
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService recovers when WebSocket emits error without close during handshake (Node 22 undici behavior)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-node22-ws-error-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  const sockets = [];
  let refreshCalls = 0;

  const FakeWs = createControlledFakeWebSocketClass((sock) => {
    const idx = sockets.length;
    sockets.push(sock);
    queueMicrotask(() => {
      if (sock.readyState !== 0) return;
      if (idx === 0) {
        // Exact Node 22 undici bug on HTTP 502 / ECONNREFUSED: emits only `error` with readyState === 0 and never emits `close`
        sock.dispatchEvent(new Event("error"));
        return;
      }
      if (idx === 1) {
        // Standard runtime behavior: emits `error` followed immediately by `close` (must not double-count or double-schedule)
        sock.dispatchEvent(new Event("error"));
        sock.triggerClose(1006, "");
        return;
      }
      sock.triggerOpen();
      sock.triggerMessage({ type: "welcome", devices: [], latestSyncSeq: 1 });
    });
  });

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    webSocketCtor: FakeWs,
    wsReconnectDelaysMs: [15, 15, 15],
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-v1", refreshToken: "ref-v1", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshCalls += 1;
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-v2", refreshToken: "ref-v2", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: "https://cloud.test" });
    await waitUntil(() => sockets.length === 3 && service.getStatusSnapshot().wsStatus === "connected", 2500);
    assert.equal(sockets[0].readyState, 0);
    assert.equal(refreshCalls, 1);
    assert.ok(sockets[2].url.includes("token=tok-v2"));
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService recovers from real HTTP 502 handshake responses over native WebSocket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-real-502-ws-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  let upgradeAttempts = 0;
  const openServerSockets = new Set();

  function sendWsTextFrame(sock, text) {
    const payload = Buffer.from(text, "utf8");
    const header = Buffer.from([0x81, payload.byteLength]);
    sock.write(Buffer.concat([header, payload]));
  }

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/v1/ws")) {
      res.writeHead(502);
      res.end("Bad Gateway");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.on("upgrade", (req, socket) => {
    upgradeAttempts += 1;
    if (upgradeAttempts <= 2) {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 11\r\nConnection: close\r\n\r\nBad Gateway");
      socket.end();
      return;
    }
    openServerSockets.add(socket);
    socket.on("close", () => openServerSockets.delete(socket));
    const key = String(req.headers["sec-websocket-key"] || "");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sendWsTextFrame(socket, JSON.stringify({ type: "welcome", devices: [], latestSyncSeq: 1 }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/v1/ws`;

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    wsReconnectDelaysMs: [25, 25, 25],
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify") || url.endsWith("/v1/auth/refresh")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-live", refreshToken: "ref-live", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: baseUrl,
            wsUrl,
            storageEndpoint: `${baseUrl}/v1/storage/local`,
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: baseUrl });
    await waitUntil(() => upgradeAttempts >= 3 && service.getStatusSnapshot().wsStatus === "connected", 4000);
    assert.equal(upgradeAttempts, 3);
    assert.equal(service.getStatusSnapshot().wsStatus, "connected");
  } finally {
    service.close();
    for (const s of openServerSockets) {
      try { s.destroy(); } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeylineCloudService aborts stalled CONNECTING socket on timeout and on explicit resetBackoff reconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-connect-timeout-"));
  const store = new AgentStore(dir);
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const keychain = new Map();
  const sockets = [];

  const FakeWs = createControlledFakeWebSocketClass((sock) => {
    const idx = sockets.length;
    sockets.push(sock);
    // Simulate Node 22 undici emitting synchronous `error` before readyState changes when close() is called in CONNECTING
    const origClose = sock.close.bind(sock);
    sock.close = (code, reason) => {
      if (sock.readyState === 0) {
        sock.dispatchEvent(new Event("error"));
      }
      return origClose(code, reason);
    };
    if (idx >= 2) {
      queueMicrotask(() => {
        if (sock.readyState === 0) {
          sock.triggerOpen();
          sock.triggerMessage({ type: "welcome", devices: [], latestSyncSeq: 1 });
        }
      });
    }
  });

  const service = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => keychain.get(k) ?? null,
      set: async (k, v) => { keychain.set(k, v); },
      delete: async (k) => { keychain.delete(k); },
    },
    webSocketCtor: FakeWs,
    wsConnectTimeoutMs: 70,
    wsReconnectDelaysMs: [20, 20, 20],
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/email/verify")) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: "u1", email: "dev@keyline.ai", displayName: "Dev", plan: "beta", region: "cn-hangzhou" },
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "tok-live", refreshToken: "ref-live", expiresAt: Date.now() + 900_000 },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: "https://cloud.test",
            wsUrl: "wss://cloud.test/v1/ws",
            storageEndpoint: "https://cloud.test/v1/storage/local",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, devices: [] }), { status: 200 });
    },
  });

  try {
    await service.verifyEmailCode({ email: "dev@keyline.ai", code: "123456", serverUrl: "https://cloud.test" });
    // Socket 0 hangs -> connect timeout aborts it and schedules Socket 1
    await waitUntil(() => sockets.length === 2, 2000);
    assert.equal(sockets[0].closedWith?.code, 4000);
    // Socket 1 also hangs -> explicit resetBackoff reconnect (Refresh button) immediately aborts it and opens Socket 2
    await service.connectRealtime({ resetBackoff: true });
    await waitUntil(() => sockets.length === 3 && service.getStatusSnapshot().wsStatus === "connected", 2000);
    assert.equal(sockets[1].closedWith?.code, 1000);
    assert.equal(service.getStatusSnapshot().wsStatus, "connected");
  } finally {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop signup returns challenges without signing in and preserves OAuth PKCE through retries", async (t) => {
  const { KeylineCloudService } = await import("./keyline-cloud.ts");
  const { readHumanAnswer } = await import("./human-verification.ts");
  const dir = mkdtempSync(join(tmpdir(), "keyline-human-test-"));
  const store = new AgentStore(dir);
  const email = "new@example.test";
  const challenge = { id: "test-image", image: "data:image/png;base64,AA==", expiresAt: Date.now() + 60_000 };
  const required = () => Response.json({ code: "HUMAN_VERIFICATION_REQUIRED", message: "Check image", challenge }, { status: 403 });
  const human = { id: challenge.id, answer: "00123" };
  let firstVerifier, count = 0;
  const service = new KeylineCloudService({
    store,
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body);
      if (path === "/v1/auth/email/code") {
        assert.equal(body.email, email);
        if (!body.human) return required();
        assert.deepEqual(body.human, human);
        return Response.json({ ok: true, sent: true });
      }
      if (path === "/v1/auth/oauth/github/start") return Response.json({ state: "test-state", authorizationUrl: "https://example.test" });
      assert.equal(path, "/v1/auth/oauth/github/exchange");
      assert.equal(body.grantCode, "grant-test");
      assert.ok(body.codeVerifier);
      firstVerifier ??= body.codeVerifier;
      assert.equal(body.codeVerifier, firstVerifier);
      count++;
      if (!body.human) return required();
      assert.deepEqual(body.human, human);
      return Response.json({ code: "EXPIRED", message: "Test grant expired" }, { status: 400 });
    },
  });
  t.after(() => {
    service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(readHumanAnswer({ ...human, extra: 1 }), human);
  assert.throws(() => readHumanAnswer({ id: human.id, answer: "123" }));
  const first = await service.sendEmailCode({ email });
  assert.equal(first.sent, false);
  assert.deepEqual(first.challenge, challenge);
  assert.equal((await service.sendEmailCode({ email, human })).sent, true);
  const { state } = await service.startOAuth({ provider: "github" });
  const request = { provider: "github", grantCode: "grant-test", state };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await service.completeOAuth(request)).challenge, challenge);
    assert.equal(service.isSignedIn(), false);
  }
  await assert.rejects(service.completeOAuth({ ...request, human }), /Test grant expired/);
  assert.equal(count, 3);
  assert.equal(service.pendingOAuth.has(state), false);
});

test("WP4 buildDeviceCapabilitiesSnapshot reports sanitized os, arch, toolchains, and boundSpaces without leaking any local absolute paths", async (t) => {
  const { buildDeviceCapabilitiesSnapshot } = await import("./keyline-cloud.ts");
  const dir = mkdtempSync(join(tmpdir(), "keyline-cap-heartbeat-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.listOrganizations()[0] ?? store.workspace.upsertOrganization({ name: "个人空间", activate: true });
  const secretCwd = join(dir, "top-secret-local-repo");
  const secretWiki = join(dir, "top-secret-local-wiki");
  const secretRef = join(dir, "top-secret-local-ref");
  const proj = store.workspace.upsertProject({
    orgId: org.id,
    name: "Keyline",
    slug: "keyline",
    defaultCwd: secretCwd,
    wikiDir: secretWiki,
    referencePaths: [secretRef],
  });
  store.workspace.upsertProject({
    orgId: org.id,
    name: "纯文档空间",
    slug: "docs-only",
  });
  store.workspace.upsertSpaceDeviceBinding({
    spaceKey: proj.spaceKey,
    projectId: proj.id,
    allowRemoteExec: false,
  });

  const caps = buildDeviceCapabilitiesSnapshot(store, {
    platform: "darwin",
    arch: "arm64",
    toolchains: ["node", "git", "cargo"],
  });
  assert.equal(caps.os, "darwin");
  assert.equal(caps.arch, "arm64");
  assert.deepEqual(caps.toolchains, ["cargo", "git", "node"]);
  assert.deepEqual(caps.boundSpaces, [
    { spaceKey: "docs-only", allowRemoteExec: false, hasLocalCwd: false },
    { spaceKey: "keyline", allowRemoteExec: false, hasLocalCwd: true },
  ]);

  const serialized = JSON.stringify(caps);
  assert.equal(serialized.includes(secretCwd), false, "heartbeat must never leak localCwd");
  assert.equal(serialized.includes(secretWiki), false, "heartbeat must never leak localWikiDir");
  assert.equal(serialized.includes(secretRef), false, "heartbeat must never leak localReferencePaths");
  assert.equal(serialized.includes("top-secret-local"), false);
  assert.ok(caps.supportedFeatures?.includes("space_peer_exec.v1"));
});

test("Phase 2 KeylineCloudService.callSpacePeerRpc signs Ed25519 envelope, sends over WS, and reassembles chunked responses", async (t) => {
  const { KeylineCloudService, buildDeviceCapabilitiesSnapshot, cloudSessionKeychainKey } = await import("./keyline-cloud.ts");
  const { verifySpacePeerRequest, computePublicKeyFingerprint } = await import("./space-peer-crypto.ts");
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-peer-rpc-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const secretsMap = new Map();
  const sentFrames = [];
  const fakeSocket = {
    readyState: 1,
    send(raw) {
      sentFrames.push(JSON.parse(String(raw)));
    },
    close() {},
  };

  let devicesUpdatedCount = 0;
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => secretsMap.get(k) ?? null,
      set: async (k, v) => { secretsMap.set(k, v); },
      delete: async (k) => { secretsMap.delete(k); },
    },
    callbacks: {
      onDevicesUpdated: () => { devicesUpdatedCount += 1; },
    },
  });
  t.after(() => cloud.close());

  const pubKey = await cloud.ensureDeviceKeyPair();
  const caps = buildDeviceCapabilitiesSnapshot(store);
  assert.equal(caps.devicePublicKeyFingerprint, computePublicKeyFingerprint(pubKey));

  // Inject authenticated WS state & Keychain session bundle for deterministic transport test
  const localId = store.workspace.getOrCreateLocalDeviceId();
  cloud.state.user = { id: "u1", email: "a@b.c", displayName: "A", plan: "pro", region: "cn" };
  const tokenBundle = {
    accessToken: "tok-access",
    refreshToken: "tok-refresh",
    expiresAt: Date.now() + 3600_000,
    deviceId: localId,
    userId: "u1",
    serverUrl: cloud.state.serverUrl,
  };
  secretsMap.set(cloudSessionKeychainKey(cloud.state.serverUrl), JSON.stringify(tokenBundle));
  cloud.cachedTokens = tokenBundle;
  cloud.ws = fakeSocket;

  const rpcPromise = cloud.callSpacePeerRpc({
    targetDeviceId: "dev-win-02",
    spaceKey: "keyline",
    method: "space_peer_exec",
    payload: { spaceKey: "keyline", command: "npm test" },
    timeoutMs: 10_000,
  });

  // Wait a microtask for async init & signing
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentFrames.length, 1);
  const frame = sentFrames[0];
  assert.equal(frame.type, "rpc:request");
  assert.equal(frame.targetDeviceId, "dev-win-02");
  assert.equal(frame.method, "space_peer_exec");

  const verified = verifySpacePeerRequest({
    rawArgs: frame.args,
    expectedTargetDeviceId: "dev-win-02",
    expectedCallerDeviceId: localId,
    expectedMethod: "space_peer_exec",
    trustedPublicKey: pubKey,
  });
  assert.equal(verified.ok, true);

  // Deliver chunked rpc:response back over WS
  const fullBody = JSON.stringify({ ok: true, result: { exitCode: 0, stdout: "CHUNKED_OK" } });
  const mid = Math.floor(fullBody.length / 2);
  await cloud.handleWsMessage(JSON.stringify({
    type: "rpc:chunk",
    transferId: "tx-1",
    kind: "rpc:response",
    reqId: frame.reqId,
    chunkIndex: 0,
    totalChunks: 2,
    data: fullBody.slice(0, mid),
  }));
  await cloud.handleWsMessage(JSON.stringify({
    type: "rpc:chunk",
    transferId: "tx-1",
    kind: "rpc:response",
    reqId: frame.reqId,
    chunkIndex: 1,
    totalChunks: 2,
    data: fullBody.slice(mid),
  }));

  const res = await rpcPromise;
  assert.deepEqual(res, { exitCode: 0, stdout: "CHUNKED_OK" });

  // presence:update invokes onDevicesUpdated callback (drives Phase 3 offline queue auto-resume)
  await cloud.handleWsMessage(JSON.stringify({
    type: "presence:update",
    devices: [{ deviceId: "dev-win-02", name: "Win", platform: "win32", arch: "x64", appVersion: "0.5.1", online: true, lastSeenAt: Date.now(), capabilities: {} }],
  }));
  assert.equal(devicesUpdatedCount, 1);
});

test("KeylineCloudService keeps rotated refresh token in memory if Keychain write fails and flushes on host reconnect or shutdown", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-keychain-retry-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const secretsMap = new Map();
  let failKeychainSet = false;
  const serverUrl = "https://cloud.test";
  const key = cloudSessionKeychainKey(serverUrl);
  const user = { id: "u-kc", email: "kc@example.com", displayName: "KC", plan: "beta", region: "cn-hangzhou" };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user, regionRouting: null });
  secretsMap.set(key, JSON.stringify({
    accessToken: "at-1",
    refreshToken: "rt-1",
    expiresAt: Date.now() - 5_000,
    deviceId: "dev-kc-1",
    userId: user.id,
    serverUrl,
  }));

  const seenRefreshTokens = [];
  let releaseInFlightRefresh = null;
  let refreshCount = 0;
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => secretsMap.get(k) ?? null,
      set: async (k, v) => {
        if (failKeychainSet) throw new Error("Keychain locked");
        secretsMap.set(k, v);
      },
      delete: async (k) => { secretsMap.delete(k); },
    },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/v1/auth/refresh")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        seenRefreshTokens.push(body.refreshToken);
        refreshCount += 1;
        if (refreshCount === 2) {
          await new Promise((resolve) => { releaseInFlightRefresh = resolve; });
        }
        return new Response(JSON.stringify({
          ok: true,
          user,
          device: { deviceId: "dev-kc-1", name: "Mac" },
          tokens: {
            accessToken: `at-${refreshCount + 1}`,
            refreshToken: `rt-${refreshCount + 1}`,
            expiresAt: Date.now() + 3_600_000,
          },
          regionRouting: { region: "cn-hangzhou", apiBaseUrl: serverUrl, wsUrl: "wss://cloud.test/v1/ws", storageEndpoint: `${serverUrl}/v1/storage/local` },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  // 1. Keychain write fails during refresh #1: in-memory cache MUST advance to rt-2 (never stay on revoked rt-1).
  failKeychainSet = true;
  const first = await cloud.refreshTokens();
  assert.equal(first.refreshToken, "rt-2");
  assert.equal(JSON.parse(secretsMap.get(key)).refreshToken, "rt-1", "Keychain still has old token while locked");

  // 2. Host reconnect flushes pending rt-2 to Keychain once Keychain is unlocked.
  failKeychainSet = false;
  await cloud.handleHostReconnected();
  assert.equal(JSON.parse(secretsMap.get(key)).refreshToken, "rt-2", "handleHostReconnected must flush rt-2 to Keychain");

  // 3. Even if close() runs while refresh #2 is in flight, flushPendingTokenPersistence waits and persists rt-3.
  const secondPromise = cloud.refreshTokens();
  while (!releaseInFlightRefresh) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const flushPromise = cloud.flushPendingTokenPersistence(1_500);
  cloud.close();
  releaseInFlightRefresh();
  await assert.rejects(() => secondPromise, /登录已变更/);
  await flushPromise;
  assert.deepEqual(seenRefreshTokens, ["rt-1", "rt-2"]);
  assert.equal(JSON.parse(secretsMap.get(key)).refreshToken, "rt-3", "in-flight refresh during shutdown must still persist rt-3");
});

test("KeylineCloudService invalidation clears cachedTokens synchronously before async Keychain delete and persists lastError", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-invalidate-sync-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const secretsMap = new Map();
  const serverUrl = "https://cloud.test";
  const key = cloudSessionKeychainKey(serverUrl);
  const user = { id: "u-inv", email: "inv@example.com", displayName: "Inv", plan: "beta", region: "cn-hangzhou" };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user, regionRouting: null });
  secretsMap.set(key, JSON.stringify({
    accessToken: "at-old",
    refreshToken: "rt-reused",
    expiresAt: Date.now() - 1_000,
    deviceId: "dev-inv-1",
    userId: user.id,
    serverUrl,
  }));

  let refreshCalls = 0;
  let releaseDelete = null;
  let kickedReason = "";
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => secretsMap.get(k) ?? null,
      set: async (k, v) => { secretsMap.set(k, v); },
      delete: async (k) => {
        await new Promise((resolve) => { releaseDelete = resolve; });
        secretsMap.delete(k);
      },
    },
    callbacks: {
      onDeviceKicked: (reason) => { kickedReason = reason; },
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/v1/auth/refresh")) {
        refreshCalls += 1;
        return new Response(JSON.stringify({
          ok: false,
          code: "REFRESH_TOKEN_REUSE",
          message: "检测到登录令牌重放风险，已安全吊销该设备会话，请重新登录。",
        }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const refreshPromise = cloud.refreshTokens();
  while (!releaseDelete) {
    await new Promise((r) => setTimeout(r, 5));
  }

  // While async Keychain delete is still pending, session must ALREADY be cleared in memory so a concurrent caller does NOT fire a 2nd refresh!
  assert.equal(cloud.isSignedIn(), false);
  await assert.rejects(() => cloud.refreshTokens(), /尚未登录/);
  assert.equal(refreshCalls, 1, "must not fire a second /v1/auth/refresh while Keychain delete is pending");
  assert.match(kickedReason, /重放风险/);

  releaseDelete();
  await assert.rejects(() => refreshPromise, /重放风险/);
  assert.equal(secretsMap.has(key), false);

  // Persisted sessionEndedReason & lastError survive restart so AccountSettings can surface why the previous login ended.
  const restarted = new KeylineCloudService({
    store,
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
  });
  const snap = restarted.getStatusSnapshot();
  assert.equal(snap.signedIn, false);
  assert.match(snap.sessionEndedReason ?? "", /重放风险/);
  assert.match(snap.lastError ?? "", /重放风险/);
});

test("AgentDaemonServer drains onBeforeShutdown with live host IPC before replying to daemon_shutdown", async (t) => {
  const net = await import("node:net");
  const { AgentDaemonServer } = await import("./daemon-server.ts");
  const dir = mkdtempSync(join(tmpdir(), "keyline-daemon-drain-"));
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\keyline-daemon-drain-${process.pid}-${Date.now()}`
    : join(dir, "daemon.sock");
  const hostCallsReceived = [];
  let persistedBeforeAck = false;

  const daemon = new AgentDaemonServer({
    dataDir: dir,
    socketPath,
    runtimeHash: "test-hash",
    version: "0.5.1",
    handleRpc: () => ({ ok: true }),
    onBeforeShutdown: async () => {
      const res = await daemon.callHost("connector.secret_set", { key: "cloud_session", value: "rt-2" });
      assert.deepEqual(res, { saved: true });
      persistedBeforeAck = true;
    },
  });
  t.after(async () => {
    await daemon.shutdown().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  const info = await daemon.start();
  const hostSocket = net.createConnection(info.socketPath);
  t.after(() => { try { hostSocket.destroy(); } catch {} });

  let buf = "";
  let shutdownAckReceived = false;
  let ackSawPersisted = false;
  let resolveAck;
  const ackPromise = new Promise((r) => { resolveAck = r; });

  hostSocket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.type === "welcome") {
          hostSocket.write(JSON.stringify({ id: "shut-1", method: "daemon_shutdown", args: { reason: "app_exit" } }) + "\n");
        } else if (typeof msg.hostCall === "string") {
          hostCallsReceived.push(msg.method);
          // Simulate host Keychain write latency before replying
          setTimeout(() => {
            hostSocket.write(JSON.stringify({ hostReply: msg.hostCall, ok: true, result: { saved: true } }) + "\n");
          }, 25);
        } else if (msg.id === "shut-1") {
          shutdownAckReceived = true;
          ackSawPersisted = persistedBeforeAck;
          resolveAck(msg);
        }
      }
      nl = buf.indexOf("\n");
    }
  });

  await new Promise((resolve) => hostSocket.once("connect", resolve));
  hostSocket.write(JSON.stringify({ type: "hello", token: info.token, role: "host" }) + "\n");

  const ack = await ackPromise;
  assert.equal(shutdownAckReceived, true);
  assert.equal(ack.ok, true);
  assert.deepEqual(hostCallsReceived, ["connector.secret_set"]);
  assert.equal(ackSawPersisted, true, "onBeforeShutdown secret_set must finish BEFORE daemon_shutdown ACK is sent");
});

test("KeylineCloudService isolates dirty token persistence, logout, and stale 401 across account switches (Codex review fixes)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cloud-epoch-safety-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const serverUrl = "https://cloud.test";
  const key = cloudSessionKeychainKey(serverUrl);
  const userA = { id: "u-a", email: "a@example.com", displayName: "A", plan: "beta", region: "cn-hangzhou" };
  const userB = { id: "u-b", email: "b@example.com", displayName: "B", plan: "beta", region: "cn-hangzhou" };
  const routing = { region: "cn-hangzhou", apiBaseUrl: serverUrl, wsUrl: "wss://cloud.test/v1/ws", storageEndpoint: `${serverUrl}/v1/storage/local` };
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user: userA, regionRouting: routing });

  const keychainOps = [];
  const secretsMap = new Map([[key, JSON.stringify({
    accessToken: "at-a1", refreshToken: "rt-a1", expiresAt: Date.now() - 1_000,
    deviceId: "dev-1", userId: userA.id, serverUrl,
  })]]);
  let failSet = false;
  let blockBWrite = false;
  let releaseBWrite = null;
  let releaseDevicesA = null;
  let releaseLogout = null;

  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async (k) => secretsMap.get(k) ?? null,
      set: async (k, v) => {
        if (failSet) throw new Error("Keychain locked");
        const parsed = JSON.parse(v);
        if (blockBWrite && parsed.userId === userB.id) {
          await new Promise((r) => { releaseBWrite = r; });
        }
        keychainOps.push(`set:${parsed.userId}:${parsed.refreshToken}`);
        secretsMap.set(k, v);
      },
      delete: async (k) => {
        keychainOps.push("delete");
        secretsMap.delete(k);
      },
    },
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/auth/refresh") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          ok: true,
          user: userA,
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "at-a2", refreshToken: `${body.refreshToken}-rot`, expiresAt: Date.now() + 3_600_000 },
          regionRouting: routing,
        });
      }
      if (path === "/v1/auth/email/verify") {
        return Response.json({
          ok: true,
          user: userB,
          device: { deviceId: "dev-1", name: "Mac" },
          tokens: { accessToken: "at-b1", refreshToken: "rt-b1", expiresAt: Date.now() + 3_600_000 },
          regionRouting: routing,
        });
      }
      if (path === "/v1/devices") {
        const auth = init?.headers?.authorization ?? init?.headers?.Authorization ?? "";
        if (String(auth).includes("at-a2")) {
          await new Promise((r) => { releaseDevicesA = r; });
          return new Response(JSON.stringify({ ok: false, code: "DEVICE_REVOKED", message: "A revoked" }), {
            status: 401, headers: { "content-type": "application/json" },
          });
        }
        return Response.json({ ok: true, devices: [] });
      }
      if (path === "/v1/auth/logout") {
        await new Promise((r) => { releaseLogout = r; });
        return Response.json({ ok: true });
      }
      if (path === "/v1/upgrade-check") {
        return new Response(JSON.stringify({ ok: false, code: "CLIENT_UPGRADE_REQUIRED", message: "请升级桌面端" }), {
          status: 426, headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ ok: true });
    },
  });

  // 1. Account A rotates to rt-a1-rot while Keychain is locked -> pending dirty token for A.
  failSet = true;
  await cloud.refreshTokens();
  assert.equal(cloud.getStatusSnapshot().user?.id, userA.id);

  // 2. Start an in-flight /v1/devices request for A (which will return DEVICE_REVOKED later).
  const staleDevicesA = cloud.authenticatedJson("/v1/devices");
  while (!releaseDevicesA) await new Promise((r) => setTimeout(r, 5));

  // 3. Switch to Account B while Keychain write for B is in flight, and trigger flushPendingTokenPersistence!
  failSet = false;
  blockBWrite = true;
  const signInB = cloud.verifyEmailCode({ email: userB.email, code: "123456", serverUrl });
  while (!releaseBWrite) await new Promise((r) => setTimeout(r, 5));
  const flushDuringSwitch = cloud.flushPendingTokenPersistence(500);
  releaseBWrite();
  await signInB;
  await flushDuringSwitch;

  // Keychain MUST hold B (never overwritten by A's dirty token!).
  assert.equal(JSON.parse(secretsMap.get(key)).userId, userB.id);
  assert.equal(keychainOps.filter((op) => op.startsWith("set:u-a:")).length, 0);

  // 4. Stale DEVICE_REVOKED from A's in-flight /v1/devices MUST NOT invalidate B!
  releaseDevicesA();
  await assert.rejects(() => staleDevicesA, /登录已变更/);
  assert.equal(cloud.isSignedIn(), true);
  assert.equal(cloud.getStatusSnapshot().user?.id, userB.id);
  assert.equal(cloud.getStatusSnapshot().sessionEndedReason, undefined);

  // 5. 426 CLIENT_UPGRADE_REQUIRED must NOT set sessionEndedReason (only upgradeRequired + lastError).
  await assert.rejects(() => cloud.authenticatedJson("/v1/upgrade-check"), /请升级桌面端/);
  assert.equal(cloud.getStatusSnapshot().sessionEndedReason, undefined);
  assert.match(cloud.getStatusSnapshot().upgradeRequired?.message ?? "", /请升级/);

  // 6. During slow remote logout(), memory & user are detached synchronously so concurrent refresh cannot resurrect B!
  const logoutPromise = cloud.logout();
  while (!releaseLogout) await new Promise((r) => setTimeout(r, 5));
  assert.equal(cloud.isSignedIn(), false);
  assert.equal(cloud.getStatusSnapshot().signedIn, false);
  await assert.rejects(() => cloud.refreshTokens(), /尚未登录/);
  releaseLogout();
  await logoutPromise;
  assert.equal(cloud.isSignedIn(), false);
  assert.equal(secretsMap.has(key), false);
});
