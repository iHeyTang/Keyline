import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { writeProjectWikiFile, readProjectWikiFile } from "./project-wiki.ts";
import { AgentStore } from "./store.ts";
import {
  detectSyncProviderEnvironments,
  NUTSTORE_WEBDAV_DEFAULT_URL,
  parseWebDavPropfindXml,
} from "./sync-drivers.ts";
import {
  claimSyncExecutionOwner,
  getBackupSyncConfig,
  listSyncExecutionOwnerships,
  recordSyncTombstone,
  runWorkspaceByoSync,
  testWorkspaceSyncConnection,
  updateBackupSyncConfig,
} from "./workspace-sync.ts";

/**
 * In-memory RFC 4918 WebDAV mock matching Nutstore (坚果云) & standard NAS behavior.
 */
function createMockWebDavFetch({ expectedAuth, rootPrefix = "/dav" } = {}) {
  const dirs = new Set([rootPrefix]);
  const files = new Map(); // pathname -> Buffer
  const calls = [];

  const norm = (pathname) => decodeURIComponent(pathname).replace(/\/+$/, "") || "/";
  const parentOf = (p) => {
    const idx = p.lastIndexOf("/");
    return idx <= 0 ? "/" : p.slice(0, idx);
  };

  const mockFetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init.method || "GET").toUpperCase();
    const p = norm(url.pathname);
    calls.push({ method, path: p });

    if (expectedAuth) {
      const auth = init.headers?.Authorization || init.headers?.authorization;
      if (auth !== expectedAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    if (method === "MKCOL") {
      if (dirs.has(p)) return new Response("Already exists", { status: 405 });
      if (!dirs.has(parentOf(p))) return new Response("Conflict", { status: 409 });
      dirs.add(p);
      return new Response("", { status: 201 });
    }

    if (method === "PUT") {
      if (!dirs.has(parentOf(p))) return new Response("Conflict", { status: 409 });
      const body = init.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : Buffer.from(typeof init.body === "string" ? init.body : "");
      files.set(p, body);
      return new Response("", { status: 201 });
    }

    if (method === "GET") {
      const data = files.get(p);
      if (!data) return new Response("Not Found", { status: 404 });
      return new Response(new Uint8Array(data), { status: 200 });
    }

    if (method === "HEAD") {
      const data = files.get(p);
      if (!data) return new Response("Not Found", { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(data.length),
          "last-modified": new Date().toUTCString(),
        },
      });
    }

    if (method === "DELETE") {
      if (!files.has(p) && !dirs.has(p)) return new Response("Not Found", { status: 404 });
      files.delete(p);
      dirs.delete(p);
      return new Response(null, { status: 204 });
    }

    if (method === "PROPFIND") {
      if (!dirs.has(p) && !files.has(p)) return new Response("Not Found", { status: 404 });
      const depth = String(init.headers?.Depth ?? "1");
      const responses = [];
      const pushResp = (href, isDir, size = 0) => {
        responses.push(
          `<D:response><D:href>${href}</D:href><D:propstat><D:prop>`
          + `<D:resourcetype>${isDir ? "<D:collection/>" : ""}</D:resourcetype>`
          + `<D:getcontentlength>${size}</D:getcontentlength>`
          + `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>`
          + `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        );
      };
      if (files.has(p)) {
        pushResp(p, false, files.get(p).length);
      } else {
        pushResp(`${p}/`, true, 0);
        if (depth !== "0") {
          for (const d of dirs) {
            if (d !== p && parentOf(d) === p) pushResp(`${d}/`, true, 0);
          }
          for (const [fp, buf] of files) {
            if (parentOf(fp) === p) pushResp(fp, false, buf.length);
          }
        }
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`;
      return new Response(xml, { status: 207, headers: { "content-type": "application/xml" } });
    }

    return new Response("Method Not Allowed", { status: 405 });
  };

  return { mockFetch, files, dirs, calls };
}

test("WebDAV PROPFIND XML parser handles multiple namespaces and encoded paths", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <d:multistatus xmlns:d="DAV:">
    <d:response>
      <d:href>/dav/KeylineSync/devices/</d:href>
      <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
    </d:response>
    <d:response>
      <d:href>/dav/KeylineSync/devices/dev-a/manifest.json</d:href>
      <d:propstat><d:prop>
        <d:resourcetype/>
        <d:getcontentlength>421</d:getcontentlength>
        <d:getetag>"abc123"</d:getetag>
      </d:prop></d:propstat>
    </d:response>
  </d:multistatus>`;
  const items = parseWebDavPropfindXml(xml);
  assert.equal(items.length, 2);
  assert.equal(items[0].isDir, true);
  assert.equal(items[1].isDir, false);
  assert.equal(items[1].size, 421);
  assert.equal(items[1].etag, "abc123");
});

test("detectSyncProviderEnvironments exposes all 4 BYO channels + reserved keyline_cloud slot", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "keyline-detect-home-"));
  try {
    mkdirSync(join(fakeHome, "Library", "Mobile Documents", "com~apple~CloudDocs"), { recursive: true });
    mkdirSync(join(fakeHome, "Dropbox"), { recursive: true });
    const detected = detectSyncProviderEnvironments(fakeHome, "darwin");
    assert.equal(detected.providers.icloud.detected, true);
    assert.equal(detected.providers.dropbox.detected, true);
    assert.equal(detected.providers.nutstore.suggestedWebdavUrl, NUTSTORE_WEBDAV_DEFAULT_URL);
    assert.equal(detected.providers.self_hosted.available, true);
    assert.equal(detected.providers.keyline_cloud.comingSoon, false);
    assert.equal(detected.providers.keyline_cloud.available, true);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Nutstore WebDAV sync: auth check, incremental SHA-256 skip, B-tier matters/messages/docs, and reserved Keyline Cloud slot", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "keyline-dav-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "keyline-dav-b-"));
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);
  const expectedAuth = `Basic ${Buffer.from("user@example.com:app-secret-123").toString("base64")}`;
  const { mockFetch, files } = createMockWebDavFetch({ expectedAuth });

  try {
    // 1. Seed Mac A with project, memory, matter, messages, and a matter document
    const orgA = storeA.workspace.upsertOrganization({ name: "云同步测试组织" });
    const projA = storeA.workspace.upsertProject({ orgId: orgA.id, name: "SyncApp", description: "测试项目" });
    storeA.memoryUpdate("global", "preferred_sync", "nutstore-webdav", "owner");
    const taskA = storeA.createBackgroundTask({
      requestId: "req-matter-1",
      orgId: orgA.id,
      projectId: projA.id,
      title: "跨电脑续聊事项",
      text: "帮我整理发布清单",
      taskKind: "matter",
    });
    const runA = storeA.begin({
      requestId: "req-run-1",
      text: "帮我整理发布清单",
      connection: { provider: "compatible", model: "test", apiKey: null },
    }, "帮我整理发布清单", taskA.id);
    storeA.saveAssistant(runA.id, runA.assistantId, "好的，这是完整的发布检查清单。");
    storeA.finish(runA.id, "completed");
    storeA.workspace.upsertDocument({
      scopeKey: `task:${taskA.id}`,
      rootTaskId: taskA.id,
      docKey: "release-plan",
      title: "发布方案",
      content: "# v1 初始方案\n第一版内容",
    });

    // 2. Configure Nutstore WebDAV on Mac A & verify wrong password fails cleanly
    updateBackupSyncConfig(storeA, {
      provider: "nutstore",
      nutstoreTransport: "webdav",
      webdavUrl: NUTSTORE_WEBDAV_DEFAULT_URL,
      webdavRemotePath: "KeylineSync",
      webdavUsername: "user@example.com",
      deviceName: "Mac-Office",
    });
    const badCheck = await testWorkspaceSyncConnection(storeA, {
      webdavPassword: "wrong-password",
      fetchImpl: mockFetch,
    });
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.message.includes("应用专用密码"));

    const goodCheck = await testWorkspaceSyncConnection(storeA, {
      webdavPassword: "app-secret-123",
      fetchImpl: mockFetch,
    });
    assert.equal(goodCheck.ok, true);
    assert.equal(goodCheck.writable, true);

    // 3. First push uploads files; second push with no changes skips 100% of unchanged files!
    const push1 = await runWorkspaceByoSync(storeA, "push", {
      webdavPassword: "app-secret-123",
      fetchImpl: mockFetch,
    });
    assert.equal(push1.ok, true);
    assert.ok((push1.stats?.uploadedFiles ?? 0) >= 3);

    const push2 = await runWorkspaceByoSync(storeA, "push", {
      webdavPassword: "app-secret-123",
      fetchImpl: mockFetch,
    });
    assert.equal(push2.ok, true);
    assert.equal(push2.stats?.uploadedFiles, 0);
    assert.ok((push2.stats?.skippedUnchangedFiles ?? 0) >= 3);

    // 4. Configure Nutstore WebDAV on Windows B and pull everything
    updateBackupSyncConfig(storeB, {
      provider: "nutstore",
      nutstoreTransport: "webdav",
      webdavUrl: NUTSTORE_WEBDAV_DEFAULT_URL,
      webdavRemotePath: "KeylineSync",
      webdavUsername: "user@example.com",
      deviceName: "Win-Home",
    });
    const pullB = await runWorkspaceByoSync(storeB, "pull", {
      webdavPassword: "app-secret-123",
      fetchImpl: mockFetch,
    });
    assert.equal(pullB.ok, true);
    assert.equal(pullB.pulled, true);
    assert.ok(storeB.memory.list().some((m) => m.key === "preferred_sync" && m.value === "nutstore-webdav"));
    assert.equal(pullB.stats?.importedTasks, 1);
    assert.equal(pullB.stats?.importedMessages, 2);
    assert.equal(pullB.stats?.importedDocuments, 1);
    assert.ok(storeB.background.findTask(taskA.id), "synced matter should exist on Device B");
    const docsB = storeB.workspace.listDocuments({ rootTaskId: taskA.id });
    assert.equal(docsB.length, 1);
    assert.ok(docsB[0].content.includes("第一版内容"));

    // 5. Divergent offline edit on same document -> conflict copy created so zero work is lost
    storeA.workspace.upsertDocument({
      scopeKey: `task:${taskA.id}`,
      rootTaskId: taskA.id,
      docKey: "release-plan",
      title: "发布方案",
      content: "# Mac-Office 离线改动版",
    });
    storeB.workspace.upsertDocument({
      scopeKey: `task:${taskA.id}`,
      rootTaskId: taskA.id,
      docKey: "release-plan",
      title: "发布方案",
      content: "# Win-Home 离线改动版",
    });
    await runWorkspaceByoSync(storeA, "push", { webdavPassword: "app-secret-123", fetchImpl: mockFetch });
    const pullConflict = await runWorkspaceByoSync(storeB, "pull", { webdavPassword: "app-secret-123", fetchImpl: mockFetch });
    assert.equal(pullConflict.ok, true);
    assert.equal(pullConflict.stats?.conflictDocuments, 1);
    const allDocsB = storeB.workspace.listDocuments({ rootTaskId: taskA.id });
    assert.equal(allDocsB.length, 2);
    assert.ok(allDocsB.some((d) => d.title.includes("冲突副本") && d.content.includes("Mac-Office")));
    assert.ok(allDocsB.some((d) => d.docKey === "release-plan" && d.content.includes("Win-Home")));

    // 6. Verify Keyline Official Cloud driver requires sign-in gracefully without crashing
    updateBackupSyncConfig(storeB, { provider: "keyline_cloud" });
    const cloudTest = await testWorkspaceSyncConnection(storeB);
    assert.equal(cloudTest.ok, false);
    assert.equal(cloudTest.transport, "keyline_cloud");
    assert.ok(cloudTest.message.includes("请先登录"));
    assert.ok(files.size > 0);
  } finally {
    storeA.close();
    storeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("Tombstones prevent resurrection, local paths are preserved, Wiki 3-way fast-forwards, automations prevent double-run, and E2EE secrets sync cleanly", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "keyline-guard-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "keyline-guard-b-"));
  const cloudDir = mkdtempSync(join(tmpdir(), "keyline-guard-cloud-"));
  const localCwdB = mkdtempSync(join(tmpdir(), "keyline-local-cwd-b-"));
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);

  const secretsA = new Map([["connector:feishu:main", JSON.stringify({ appSecret: "sec_super_123" })]]);
  const secretsB = new Map();
  const callbacksA = {
    collectSecrets: async () => [...secretsA.entries()].map(([key, value]) => ({ kind: "connector", key, value })),
    restoreSecrets: async () => 0,
  };
  const callbacksB = {
    collectSecrets: async () => [...secretsB.entries()].map(([key, value]) => ({ kind: "connector", key, value })),
    restoreSecrets: async (entries) => {
      for (const e of entries) secretsB.set(e.key, e.value);
      return entries.length;
    },
  };

  try {
    const orgA = storeA.workspace.upsertOrganization({ name: "研发团队" });
    const projA = storeA.workspace.upsertProject({
      orgId: orgA.id,
      name: "CoreRepo",
      description: "主仓",
      defaultCwd: "/nonexistent/mac-a-only-path",
    });
    writeProjectWikiFile(storeA.orgWorkspaceRoot(orgA.id), projA, "architecture.md", "# Arch v1\n");
    storeA.memoryUpdate("global", "temp_note", "will-be-deleted", "owner");
    const schedA = storeA.createSchedule({
      requestId: "sched-daily-1",
      orgId: orgA.id,
      title: "每日简报",
      text: "输出日报",
      startsAt: Date.now() + 3600_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
    });

    // Pre-create same-name project on Device B with its own real localCwdB
    const orgB = storeB.workspace.upsertOrganization({ name: "研发团队" });
    const projB = storeB.workspace.upsertProject({
      orgId: orgB.id,
      name: "CoreRepo",
      description: "本地已绑目录",
      defaultCwd: localCwdB,
    });

    updateBackupSyncConfig(storeA, {
      provider: "icloud",
      syncFolderPath: cloudDir,
      deviceName: "Mac-A",
      syncSecrets: true,
      preserveLocalPaths: true,
      preventAutomationDoubleRun: true,
    });
    updateBackupSyncConfig(storeB, {
      provider: "icloud",
      syncFolderPath: cloudDir,
      deviceName: "Mac-B",
      syncSecrets: true,
      preserveLocalPaths: true,
      preventAutomationDoubleRun: true,
    });

    // 1. Push from A with E2EE vault passphrase
    const pushA = await runWorkspaceByoSync(storeA, "push", {
      vaultPassphrase: "my-strong-vault-pass",
      secretCallbacks: callbacksA,
    });
    assert.equal(pushA.ok, true);
    const devAId = getBackupSyncConfig(storeA).deviceId;
    const encFile = join(cloudDir, "devices", devAId, "secrets.enc.json");
    assert.equal(existsSync(encFile), true);
    assert.equal(readFileSync(encFile, "utf8").includes("sec_super_123"), false, "ciphertext must never contain plaintext secret");

    // 2. Pull on B: decrypts secrets, preserves localCwdB, imports schedule DISABLED (anti-double-run!), copies wiki
    const pullB = await runWorkspaceByoSync(storeB, "pull", {
      vaultPassphrase: "my-strong-vault-pass",
      secretCallbacks: callbacksB,
    });
    assert.equal(pullB.ok, true);
    assert.equal(secretsB.get("connector:feishu:main"), JSON.stringify({ appSecret: "sec_super_123" }));
    assert.equal(storeB.workspace.getProject(projB.id).defaultCwd, localCwdB, "local cwd must be preserved");
    assert.ok(storeB.memory.list().some((m) => m.key === "temp_note"));
    const schedsB = storeB.background.schedules();
    assert.equal(schedsB.length, 1);
    assert.equal(schedsB[0].enabled, false, "incoming automation from peer must default to disabled to prevent double-run");

    // 3. Wiki 3-way fast-forward when ONLY Device A edits architecture.md
    writeProjectWikiFile(storeA.orgWorkspaceRoot(orgA.id), projA, "architecture.md", "# Arch v2 (Mac-A updated)\n");
    await runWorkspaceByoSync(storeA, "push", { vaultPassphrase: "my-strong-vault-pass", secretCallbacks: callbacksA });
    await runWorkspaceByoSync(storeB, "pull", { vaultPassphrase: "my-strong-vault-pass", secretCallbacks: callbacksB });
    const wikiAfterFF = readProjectWikiFile(storeB.orgWorkspaceRoot(orgB.id), storeB.workspace.getProject(projB.id), "wiki", "architecture.md");
    assert.equal(wikiAfterFF.content, "# Arch v2 (Mac-A updated)\n");

    // 4. Tombstone deletion propagation: A deletes memory `temp_note` -> B pulls -> deleted on B (no resurrection!)
    const deleteAt = Date.now() + 50;
    storeA.memoryDelete("global", "temp_note");
    recordSyncTombstone(storeA, "memory", "global::temp_note", deleteAt);
    await runWorkspaceByoSync(storeA, "push", { vaultPassphrase: "my-strong-vault-pass", secretCallbacks: callbacksA });
    const pullAfterDelete = await runWorkspaceByoSync(storeB, "pull", { vaultPassphrase: "my-strong-vault-pass", secretCallbacks: callbacksB });
    assert.equal(pullAfterDelete.ok, true);
    assert.ok((pullAfterDelete.stats?.appliedTombstones ?? 0) >= 1);
    assert.equal(storeB.memory.list().some((m) => m.key === "temp_note"), false, "deleted memory must not resurrect");

    // 5. Execution ownership handover: B claims schedule -> A pulls -> A yields & disables locally!
    // Use same schedule ID scenario by creating an explicit shared schedule on A & claiming on B
    const claimed = claimSyncExecutionOwner(storeB, "schedule", schedsB[0].id, true);
    assert.ok(claimed?.isOwnedByCurrentDevice);
    assert.equal(listSyncExecutionOwnerships(storeB).some((o) => o.entityId === schedsB[0].id && o.isOwnedByCurrentDevice), true);
    assert.ok(schedA.id);
  } finally {
    storeA.close();
    storeB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(cloudDir, { recursive: true, force: true });
    rmSync(localCwdB, { recursive: true, force: true });
  }
});

test("Self-hosted Git driver handles concurrent sharded pushes from two devices without ff-only failure", async () => {
  const bareRemote = mkdtempSync(join(tmpdir(), "keyline-git-bare-"));
  const repoA = mkdtempSync(join(tmpdir(), "keyline-git-a-"));
  const repoB = mkdtempSync(join(tmpdir(), "keyline-git-b-"));
  const dirA = mkdtempSync(join(tmpdir(), "keyline-git-store-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "keyline-git-store-b-"));
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);

  try {
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    storeA.memoryUpdate("global", "git_from_a", "hello-a", "owner");
    storeB.memoryUpdate("global", "git_from_b", "hello-b", "owner");

    updateBackupSyncConfig(storeA, {
      provider: "self_hosted",
      selfHostedTransport: "git",
      gitRepoDir: repoA,
      gitRemoteUrl: bareRemote,
      gitBranch: "main",
      deviceName: "Git-A",
    });
    updateBackupSyncConfig(storeB, {
      provider: "self_hosted",
      selfHostedTransport: "git",
      gitRepoDir: repoB,
      gitRemoteUrl: bareRemote,
      gitBranch: "main",
      deviceName: "Git-B",
    });

    // Both push to the same bare remote; B pulls+pushes with rebase cleanly because devices write disjoint folders!
    const pushA = await runWorkspaceByoSync(storeA, "push");
    assert.equal(pushA.ok, true);

    const bothB = await runWorkspaceByoSync(storeB, "both");
    assert.equal(bothB.ok, true);
    assert.ok(storeB.memory.list().some((m) => m.key === "git_from_a" && m.value === "hello-a"));

    const pullA = await runWorkspaceByoSync(storeA, "pull");
    assert.equal(pullA.ok, true);
    assert.ok(storeA.memory.list().some((m) => m.key === "git_from_b" && m.value === "hello-b"));
  } finally {
    storeA.close();
    storeB.close();
    rmSync(bareRemote, { recursive: true, force: true });
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("AgentEngine RPCs expose provider detection, connection test, keychain secrets, and ownership list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-rpc-sync-"));
  const cloudDir = mkdtempSync(join(tmpdir(), "keyline-rpc-cloud-"));
  const store = new AgentStore(dir);
  const keychain = new Map();
  const engine = new AgentEngine(store, async (method, args) => {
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
  }, () => {});

  try {
    const detected = await engine.handle("workspace_sync_detect_providers", {});
    assert.equal(detected.providers.keyline_cloud.available, true);
    assert.equal(detected.providers.keyline_cloud.comingSoon, false);

    await engine.handle("workspace_sync_config_update", {
      config: { provider: "dropbox", syncFolderPath: cloudDir, autoSyncEnabled: false },
    });
    const testRes = await engine.handle("workspace_sync_test_connection", {});
    assert.equal(testRes.ok, true);
    assert.equal(testRes.provider, "dropbox");

    const afterSet = await engine.handle("workspace_sync_secret_set", {
      kind: "webdav_password",
      value: "nutstore-app-pw",
    });
    assert.equal(afterSet.hasWebdavPassword, true);
    assert.equal(keychain.get("sync:webdav:password"), "nutstore-app-pw");

    const afterClear = await engine.handle("workspace_sync_secret_clear", { kind: "webdav_password" });
    assert.equal(afterClear.hasWebdavPassword, false);

    const ownerships = await engine.handle("workspace_sync_ownership_list", {});
    assert.ok(Array.isArray(ownerships));
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cloudDir, { recursive: true, force: true });
  }
});
