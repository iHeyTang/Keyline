import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createHeadlessHostAdapter,
  EncryptedFileSecretStore,
  HEADLESS_MASTER_KEY_FILENAME,
  HEADLESS_SECRET_VAULT_FILENAME,
} from "./headless-host.ts";
import { buildDeviceCapabilitiesSnapshot, KeylineCloudService } from "./keyline-cloud.ts";
import { HEADLESS_ADMIN_METHODS, remoteWorkspaceArgs } from "./remote-workspace.ts";
import { AgentStore } from "./store.ts";

function createTempDir(prefix = "keyline-headless-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitForFile(filePath, timeoutMs = 45_000, checkAbort = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8").trim();
      if (content) return content;
    }
    checkAbort?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  const extra = checkAbort?.(true);
  throw new Error(`Timed out waiting for file: ${filePath}${extra ? ` (${extra})` : ""}`);
}

async function callBridge(bridge, endpoint, body) {
  const res = await fetch(`http://${bridge.host || "127.0.0.1"}:${bridge.port}${endpoint}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res.json();
}

function startMockCloudServer() {
  const issuedCodes = new Map();
  let redeemCount = 0;
  let lastRegisteredDevice = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      const url = new URL(req.url || "/", "http://127.0.0.1");

      const sendJson = (status, data) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(data));
      };

      if (req.method === "POST" && url.pathname === "/v1/auth/handoff/create") {
        if (!req.headers.authorization?.startsWith("Bearer ")) {
          return sendJson(401, { ok: false, code: "UNAUTHORIZED", message: "missing token" });
        }
        const code = "PAIR-9821";
        issuedCodes.set(code, { userId: "usr_headless_1", email: "ops@example.com" });
        return sendJson(200, {
          ok: true,
          code,
          expiresInSeconds: 300,
          expiresAt: Date.now() + 300_000,
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/handoff/redeem") {
        redeemCount += 1;
        const entry = issuedCodes.get(String(body.code || "").trim());
        if (!entry) {
          return sendJson(400, { ok: false, code: "INVALID_CODE", message: "invalid handoff code" });
        }
        issuedCodes.delete(String(body.code || "").trim());
        lastRegisteredDevice = body.device;
        return sendJson(200, {
          ok: true,
          user: {
            id: entry.userId,
            email: entry.email,
            displayName: "Headless Ops",
            plan: "personal_cloud",
            region: "cn-hangzhou",
          },
          device: {
            deviceId: body.device.deviceId,
            name: body.device.deviceName || "Linux Node",
          },
          tokens: {
            accessToken: "acc_headless_token_1",
            refreshToken: "ref_headless_token_1",
            expiresAt: Date.now() + 3600_000,
          },
          regionRouting: {
            region: "cn-hangzhou",
            apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
            wsUrl: `ws://127.0.0.1:${server.address().port}/v1/ws`,
            storageEndpoint: `http://127.0.0.1:${server.address().port}`,
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/v1/devices") {
        return sendJson(200, {
          ok: true,
          personalCloudEnabled: true,
          devices: lastRegisteredDevice
            ? [{
                deviceId: lastRegisteredDevice.deviceId,
                name: lastRegisteredDevice.deviceName || "Linux Node",
                platform: lastRegisteredDevice.platform || process.platform,
                arch: lastRegisteredDevice.arch || process.arch,
                appVersion: lastRegisteredDevice.appVersion || "0.4.6",
                capabilities: lastRegisteredDevice.capabilities || {},
                online: true,
                lastSeenAt: Date.now(),
              }]
            : [],
        });
      }

      if (req.method === "GET" && url.pathname === "/v1/meta/region") {
        const port = server.address().port;
        return sendJson(200, {
          ok: true,
          region: "cn-hangzhou",
          apiBaseUrl: `http://127.0.0.1:${port}`,
          wsUrl: `ws://127.0.0.1:${port}/v1/ws`,
          capabilities: ["workspace_device.v1", "personal_cloud.v1"],
        });
      }

      if (req.method === "GET" && url.pathname === "/v1/auth/oauth/providers") {
        return sendJson(200, { ok: true, providers: [] });
      }

      if (req.method === "GET" && url.pathname === "/v1/spaces") {
        return sendJson(200, { ok: true, spaces: [] });
      }

      return sendJson(404, { ok: false, message: `unhandled ${req.method} ${url.pathname}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        getRedeemCount: () => redeemCount,
        getLastRegisteredDevice: () => lastRegisteredDevice,
        seedHandoffCode: (code, email = "ops@example.com") => {
          issuedCodes.set(code, { userId: "usr_headless_1", email });
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("EncryptedFileSecretStore encrypts on disk, supports connector & scoped tool secrets, and rejects wrong key", async () => {
  const dir = createTempDir();
  try {
    const keyHex = randomBytes(32).toString("hex");
    const store = new EncryptedFileSecretStore({ dataDir: dir, masterKey: keyHex });

    await store.setConnectorSecret("cloud:token", "super-secret-token-value");
    await store.setToolSecret("github-sync", undefined, "pat", "ghp_global_123");
    await store.setToolSecret("github-sync", "proj-a", "pat", "ghp_project_a_456");

    assert.equal(await store.getConnectorSecret("cloud:token"), "super-secret-token-value");
    assert.equal(await store.hasToolSecret("github-sync", undefined, "pat"), true);
    assert.equal(await store.getToolSecret("github-sync", undefined, "pat"), "ghp_global_123");
    assert.equal(await store.getToolSecret("github-sync", "proj-a", "pat"), "ghp_project_a_456");
    assert.deepEqual(await store.listToolSecretKeys("github-sync", "proj-a"), ["pat"]);

    // Verify ciphertext does not leak plaintext on disk
    const rawVault = readFileSync(join(dir, HEADLESS_SECRET_VAULT_FILENAME), "utf8");
    assert.equal(rawVault.includes("super-secret-token-value"), false);
    assert.equal(rawVault.includes("ghp_global_123"), false);
    assert.equal(rawVault.includes("ghp_project_a_456"), false);

    // Reload from disk with same key
    const reloaded = new EncryptedFileSecretStore({ dataDir: dir, masterKey: keyHex });
    assert.equal(await reloaded.getConnectorSecret("cloud:token"), "super-secret-token-value");
    assert.equal(await reloaded.getToolSecret("github-sync", "proj-a", "pat"), "ghp_project_a_456");

    // Wrong key fails cleanly
    const wrong = new EncryptedFileSecretStore({ dataDir: dir, masterKey: randomBytes(32).toString("hex") });
    await assert.rejects(() => wrong.getConnectorSecret("cloud:token"), /无法解密无头密钥库/);

    // Scoped purge & delete
    assert.equal(await reloaded.purgeToolSecrets("github-sync", "proj-a"), 1);
    assert.equal(await reloaded.getToolSecret("github-sync", "proj-a", "pat"), null);
    assert.equal(await reloaded.getToolSecret("github-sync", undefined, "pat"), "ghp_global_123");
    assert.equal(await reloaded.deleteToolSecret("github-sync", undefined, "pat"), true);
    assert.equal(await reloaded.hasToolSecret("github-sync", undefined, "pat"), false);
    await reloaded.deleteConnectorSecret("cloud:token");
    assert.equal(await reloaded.getConnectorSecret("cloud:token"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EncryptedFileSecretStore supports passphrase scrypt KDF and auto-generated 0600 keyfile", async () => {
  const dir1 = createTempDir();
  const dir2 = createTempDir();
  try {
    // Passphrase KDF
    const passStore = new EncryptedFileSecretStore({ dataDir: dir1, masterKey: "my-server-passphrase" });
    await passStore.setConnectorSecret("k1", "v1");
    const vaultJson = JSON.parse(readFileSync(join(dir1, HEADLESS_SECRET_VAULT_FILENAME), "utf8"));
    assert.equal(vaultJson.kdf, "scrypt");
    assert.ok(typeof vaultJson.salt === "string" && vaultJson.salt.length > 10);

    const passReloaded = new EncryptedFileSecretStore({ dataDir: dir1, masterKey: "my-server-passphrase" });
    assert.equal(await passReloaded.getConnectorSecret("k1"), "v1");

    // Auto-generated keyfile when no env/explicit key is set
    const prevKey = process.env.KEYLINE_SECRET_KEY;
    const prevKeyFile = process.env.KEYLINE_SECRET_KEY_FILE;
    delete process.env.KEYLINE_SECRET_KEY;
    delete process.env.KEYLINE_SECRET_KEY_FILE;
    try {
      const autoStore = new EncryptedFileSecretStore({ dataDir: dir2 });
      await autoStore.setConnectorSecret("auto-key", "auto-val");
      const keyFile = join(dir2, HEADLESS_MASTER_KEY_FILENAME);
      assert.equal(existsSync(keyFile), true);
      if (process.platform !== "win32") {
        assert.equal(statSync(keyFile).mode & 0o777, 0o600);
      }
      const autoReloaded = new EncryptedFileSecretStore({ dataDir: dir2 });
      assert.equal(await autoReloaded.getConnectorSecret("auto-key"), "auto-val");
    } finally {
      if (prevKey !== undefined) process.env.KEYLINE_SECRET_KEY = prevKey;
      if (prevKeyFile !== undefined) process.env.KEYLINE_SECRET_KEY_FILE = prevKeyFile;
    }
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("createHeadlessHostAdapter handles all hostCall categories without a GUI shell", async () => {
  const dir = createTempDir();
  const notifications = [];
  let exitRequested = null;
  try {
    const adapter = createHeadlessHostAdapter({
      dataDir: dir,
      masterKey: randomBytes(32).toString("hex"),
      onNotify: (n) => notifications.push(n),
      onRequestExit: (opts) => { exitRequested = opts; },
    });

    await adapter.hostCall("connector.secret_set", { key: "feishu:bot", value: "sec_123" });
    assert.deepEqual(await adapter.hostCall("connector.secret_get", { key: "feishu:bot" }), { value: "sec_123" });
    await adapter.hostCall("connector.secret_delete", { key: "feishu:bot" });
    assert.deepEqual(await adapter.hostCall("connector.secret_get", { key: "feishu:bot" }), { value: null });

    await adapter.hostCall("tool.secret_set", { slug: "demo", key: "api_key", value: "k_99" });
    assert.deepEqual(await adapter.hostCall("tool.secret_has", { slug: "demo", key: "api_key" }), { exists: true });
    assert.deepEqual(await adapter.hostCall("tool.secret_keys", { slug: "demo" }), { keys: ["api_key"] });
    assert.deepEqual(await adapter.hostCall("tool.secret_get", { slug: "demo", key: "api_key" }), { value: "k_99" });
    assert.deepEqual(await adapter.hostCall("tool.secret_purge", { slug: "demo" }), { removed: 1 });

    assert.deepEqual(await adapter.hostCall("ephemeral.secret_purge", { runId: "r1" }), { removed: 0 });
    assert.equal(await adapter.hostCall("connector.ai_connection", {}), null);
    assert.deepEqual(await adapter.hostCall("connector.notify", { title: "Alert", urgency: "P1" }), { ok: true, headless: true });
    assert.equal(notifications.length, 1);

    const hostInfo = await adapter.hostCall("ota.host_info", {});
    assert.equal(hostInfo.otaEnabled, false);
    assert.equal(hostInfo.bundleId, "dev.keyline.headless");
    assert.ok(hostInfo.hostCapabilities.includes("headless"));

    await assert.rejects(() => adapter.hostCall("ota.apply_update", {}), /不支持桌面端热更新/);
    await assert.rejects(() => adapter.hostCall("browser_tab_create", { url: "https://example.com" }), /无头运行模式/);
    await assert.rejects(() => adapter.hostCall("unknown_host_op", {}), /无头模式不支持宿主调用/);

    const exitRes = await adapter.hostCall("app.request_exit", { preserveAsyncCommands: true });
    assert.equal(exitRes.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(exitRequested, { preserveDaemon: false, preserveAsyncCommands: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remoteWorkspaceArgs preserves strict desktop defaults and gates headless admin RPCs", () => {
  // Desktop default rejects headless admin methods & local fs scope
  assert.throws(() => remoteWorkspaceArgs("plugin_toggle", { slug: "keyline-github", enabled: true }), /无法远程/);
  assert.throws(() => remoteWorkspaceArgs("workspace_files_list", { scope: "local", rootPath: "/tmp" }), /本机桌面端/);

  // Headless admin opt-in permits allowlisted management RPCs while stripping routing fields
  assert.ok(HEADLESS_ADMIN_METHODS.has("plugin_toggle"));
  assert.deepEqual(
    remoteWorkspaceArgs(
      "plugin_toggle",
      { slug: "keyline-github", enabled: true, targetDeviceId: "dev-1", userId: "spoof" },
      { allowHeadlessAdmin: true },
    ),
    { slug: "keyline-github", enabled: true },
  );
  assert.deepEqual(
    remoteWorkspaceArgs(
      "workspace_files_list",
      { scope: "local", rootPath: "/workspace" },
      { allowHeadlessAdmin: true },
    ),
    { scope: "local", rootPath: "/workspace" },
  );

  // Even with headless admin enabled, auth / internal methods remain blocked
  assert.throws(() => remoteWorkspaceArgs("cloud_auth_handoff_create", {}, { allowHeadlessAdmin: true }), /无法远程/);
  assert.throws(() => remoteWorkspaceArgs("daemon_shutdown", {}, { allowHeadlessAdmin: true }), /无法远程/);
});

test("KeylineCloudService supports handoff pairing and declares headless capabilities", async () => {
  const dir = createTempDir();
  const mockCloud = await startMockCloudServer();
  const store = new AgentStore(dir);
  const secrets = new EncryptedFileSecretStore({ dataDir: dir, masterKey: randomBytes(32).toString("hex") });
  try {
    const caps = buildDeviceCapabilitiesSnapshot(store, { hostMode: "headless", remoteAdminEnabled: true });
    assert.equal(caps.hostMode, "headless");
    assert.equal(caps.remoteAdminEnabled, true);
    assert.ok(caps.supportedFeatures.includes("headless_node.v1"));
    assert.ok(caps.supportedFeatures.includes("remote_admin.v1"));

    const cloud = new KeylineCloudService({
      store,
      hostMode: "headless",
      remoteAdminEnabled: true,
      secrets: {
        get: (k) => secrets.getConnectorSecret(k),
        set: (k, v) => secrets.setConnectorSecret(k, v),
        delete: (k) => secrets.deleteConnectorSecret(k),
      },
    });

    mockCloud.seedHandoffCode("BOOT-4242", "founder@keyline.test");
    const status = await cloud.redeemHandoffCode({
      code: "BOOT-4242",
      serverUrl: mockCloud.url,
    });
    assert.equal(status.signedIn, true);
    assert.equal(status.user?.email, "founder@keyline.test");
    assert.equal(mockCloud.getLastRegisteredDevice()?.capabilities?.hostMode, "headless");
    assert.equal(mockCloud.getLastRegisteredDevice()?.capabilities?.remoteAdminEnabled, true);

    const created = await cloud.createHandoffCode();
    assert.equal(created.code, "PAIR-9821");
    assert.equal(created.serverUrl, mockCloud.url);

    cloud.close();
  } finally {
    store.close();
    await mockCloud.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Standalone headless process boots without Tauri, serves CLI RPC + encrypted secrets, and pairs idempotently", async () => {
  const dir = createTempDir();
  const mockCloud = await startMockCloudServer();
  const masterKey = randomBytes(32).toString("hex");
  const entryPath = fileURLToPath(new URL("./index.ts", import.meta.url));
  const major = Number(process.versions.node.split(".")[0] || "22");
  const tsFlags = major < 24 ? ["--experimental-transform-types"] : [];

  const spawnHeadless = (extraEnv = {}) => {
    const childEnv = {
      ...process.env,
      KEYLINE_DISABLE_RUNTIME_BROKER: "1",
      KEYLINE_DISABLE_AUTO_SYNC: "1",
      KEYLINE_SECRET_KEY: masterKey,
      KEYLINE_CLOUD_SERVER_URL: mockCloud.url,
      ...extraEnv,
    };
    delete childEnv.KEYLINE_DISABLE_CLI_BRIDGE;
    const child = spawn(
      process.execPath,
      [...tsFlags, entryPath, "--headless", "--data-dir", dir, "--device-name", "Cloud Worker 01", "--remote-admin"],
      {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    return {
      child,
      getLogs: () => ({ stdout, stderr }),
      stop: async () => {
        if (child.exitCode !== null) return child.exitCode;
        child.kill("SIGTERM");
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
            resolve(-1);
          }, 15_000);
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolve(code ?? 0);
          });
        });
      },
    };
  };

  try {
    const checkChild = (proc) => (onTimeout = false) => {
      if (proc.child.exitCode !== null) {
        throw new Error(`Headless process exited early with code ${proc.child.exitCode}; logs=${JSON.stringify(proc.getLogs())}`);
      }
      return onTimeout ? `logs=${JSON.stringify(proc.getLogs())}` : undefined;
    };

    mockCloud.seedHandoffCode("FIRST-BOOT-CODE", "cloud-worker@keyline.test");
    const first = spawnHeadless({ KEYLINE_HANDOFF_CODE: "FIRST-BOOT-CODE" });
    try {
      const bridgeRaw = await waitForFile(join(dir, "cli-bridge.json"), 45_000, checkChild(first));
      const bridge = JSON.parse(bridgeRaw);

      // Wait until startup pairing finishes
      const deadline = Date.now() + 25_000;
      let cloudStatus = null;
      while (Date.now() < deadline) {
        const res = await callBridge(bridge, "/rpc", { method: "cloud_status_get", args: {} });
        if (res.ok && res.result?.signedIn) {
          cloudStatus = res.result;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(cloudStatus?.signedIn, `Expected headless node to pair via KEYLINE_HANDOFF_CODE; logs=${JSON.stringify(first.getLogs())}`);
      assert.equal(cloudStatus.user?.email, "cloud-worker@keyline.test");
      assert.equal(cloudStatus.deviceName, "Cloud Worker 01");
      assert.equal(mockCloud.getRedeemCount(), 1);

      const health = await callBridge(bridge, "/health");
      assert.equal(health.ok, true);
      assert.equal(health.summary?.headless, true);
      assert.equal(health.summary?.remoteAdmin, true);

      // OTA status returns headless host info cleanly without hanging
      const ota = await callBridge(bridge, "/rpc", { method: "ota_status_get", args: {} });
      assert.equal(ota.ok, true);
      assert.equal(ota.result.hostInfo.otaEnabled, false);
      assert.equal(ota.result.hostInfo.bundleId, "dev.keyline.headless");

      // Verify cloud session tokens were encrypted in headless-secrets.enc.json (never plaintext)
      const vaultPath = join(dir, HEADLESS_SECRET_VAULT_FILENAME);
      assert.equal(existsSync(vaultPath), true);
      const rawVault = readFileSync(vaultPath, "utf8");
      assert.equal(rawVault.includes("acc_headless_token_1"), false);
      assert.equal(rawVault.includes("ref_headless_token_1"), false);
    } finally {
      const exitCode = await first.stop();
      assert.equal(exitCode, 0);
    }

    // Second boot with the SAME stale one-time KEYLINE_HANDOFF_CODE should restore saved
    // encrypted session cleanly and NOT re-redeem the consumed one-time code!
    rmSync(join(dir, "cli-bridge.json"), { force: true });
    const second = spawnHeadless({ KEYLINE_HANDOFF_CODE: "FIRST-BOOT-CODE" });
    try {
      const bridgeRaw = await waitForFile(join(dir, "cli-bridge.json"), 45_000, checkChild(second));
      const bridge = JSON.parse(bridgeRaw);
      await new Promise((r) => setTimeout(r, 400));
      const statusRes = await callBridge(bridge, "/rpc", { method: "cloud_status_get", args: {} });
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.result.signedIn, true);
      assert.equal(statusRes.result.user?.email, "cloud-worker@keyline.test");
      assert.equal(mockCloud.getRedeemCount(), 1, "Consumed handoff code must not be re-redeemed after restart");
    } finally {
      const exitCode = await second.stop();
      assert.equal(exitCode, 0);
    }
  } finally {
    await mockCloud.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
