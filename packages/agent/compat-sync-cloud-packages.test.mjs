import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { KeylineCloudService, KEYLINE_CLOUD_PROTOCOL_VERSION } from "./keyline-cloud.ts";
import { createZipArchive, sha256Hex } from "./ktool-zip.ts";
import { validateMicroToolManifest } from "./micro-tool-runner.ts";
import { validateKeylinePluginManifest } from "./plugins/plugin-registry.ts";
import { SpaceCloudClient } from "./space-client.ts";
import { AgentStore } from "./store.ts";
import {
  applyPreservedUnknownFieldsToWorkspacePayload,
  captureUnknownFieldsFromWorkspacePayload,
  checkRemoteSyncCompat,
  SyncSchemaTooNewError,
} from "./sync-compat.ts";
import { inspectKpackArchive, KPACK_FORMAT_V1 } from "./template-pack.ts";
import {
  assertAppVersionCompatible,
  extractMinAppVersion,
  formatMinAppVersionLabel,
  IncompatibleAppVersionError,
  maxMinAppVersion,
  satisfiesVersionRequirement,
} from "./version-compat.ts";
import {
  collectWorkspaceBackupV2Entries,
  exportFullWorkspaceBackupArchive,
  inspectFullWorkspaceBackupArchive,
  restoreWorkspaceBackupV2FromFileMap,
} from "./workspace-backup-v2.ts";
import { runWorkspaceByoSync, updateBackupSyncConfig } from "./workspace-sync.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeMemorySecrets() {
  const map = new Map();
  return {
    async get(k) { return map.get(k) ?? null; },
    async set(k, v) { map.set(k, v); },
    async delete(k) { map.delete(k); },
  };
}

test("KeylineCloudService sends X-Keyline-* headers, gates unsupported cloud capabilities, and halts reconnect on 426", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-compat-p23-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const seenHeaders = [];
  let mode = "old_cloud_no_spaces";

  const mockFetch = async (url, init = {}) => {
    const h = Object.fromEntries(new Headers(init.headers).entries());
    seenHeaders.push({ url: String(url), headers: h });

    if (String(url).endsWith("/v1/meta/region")) {
      return new Response(
        JSON.stringify({
          ok: true,
          region: "cn-test",
          apiBaseUrl: "https://cloud.test",
          wsUrl: "wss://cloud.test/v1/ws",
          storageEndpoint: "https://cloud.test/storage",
          serverVersion: "0.4.0",
          protocolVersion: 1,
          minDesktopVersion: "0.4.0",
          capabilities: mode === "old_cloud_no_spaces"
            ? ["sync.v3", "workspace_projection.v1", "marketplace.v1"]
            : ["sync.v3", "workspace_projection.v1", "spaces.v1", "marketplace.v1"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (String(url).endsWith("/v1/auth/oauth/providers")) {
      if (mode === "require_upgrade_426") {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "CLIENT_UPGRADE_REQUIRED",
            message: "请升级客户端到 0.9.0",
            minDesktopVersion: "0.9.0",
            recommendedDesktopVersion: "0.9.0",
          }),
          { status: 426, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
    }
    if (mode === "require_upgrade_426") {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "CLIENT_UPGRADE_REQUIRED",
          message: "客户端版本过旧，请升级到 0.9.0",
          minDesktopVersion: "0.9.0",
        }),
        { status: 426, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const cloud = new KeylineCloudService({
    store,
    secrets: makeMemorySecrets(),
    fetchImpl: mockFetch,
  });
  onCleanup(() => cloud.close());

  await cloud.fetchServerMeta("https://cloud.test");

  // 1. Headers were injected on every request
  assert.ok(seenHeaders.length >= 1);
  assert.equal(seenHeaders[0].headers["x-keyline-client-kind"], "desktop");
  assert.equal(seenHeaders[0].headers["x-keyline-protocol-version"], String(KEYLINE_CLOUD_PROTOCOL_VERSION));
  assert.ok(seenHeaders[0].headers["x-keyline-client-version"]);

  // 2. Old cloud without spaces.v1 capability is blocked before issuing HTTP request
  assert.equal(cloud.supports("sync.v3"), true);
  assert.equal(cloud.supports("spaces.v1"), false);
  const spaceClient = new SpaceCloudClient(cloud, mockFetch);
  const callsBefore = seenHeaders.length;
  await assert.rejects(() => spaceClient.listMySpaces(), /暂不支持「团队管理」/);
  assert.equal(seenHeaders.length, callsBefore, "must fail fast via capability check without sending HTTP 404 request");

  // 3. HTTP 426 sets upgradeRequired in cloud status snapshot
  mode = "require_upgrade_426";
  await assert.rejects(() => cloud.sendEmailCode({ email: "a@b.com", serverUrl: "https://cloud.test" }), /升级/);
  const status = cloud.getStatusSnapshot();
  assert.equal(status.upgradeRequired?.minDesktopVersion, "0.9.0");
});

test("multi-device sync preserves unknown future entity & root fields across pull -> edit -> push roundtrip", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-compat-p23-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const now = Date.now();
  const org = store.workspace.upsertOrganization({ name: "研发空间", slug: "rd-space", activate: true }, now);
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "架构师", slug: "architect", description: "初版" }, now);

  // Simulate a newer Keyline peer pushing workspace.json with future fields on org, agent, and root
  const remoteWorkspace = {
    organizations: [
      { id: org.id, name: "研发空间", slug: "rd-space", futureBillingTier: "team-enterprise" },
    ],
    projects: [],
    agents: [
      {
        id: agent.id,
        orgId: org.id,
        name: "架构师",
        slug: "architect",
        description: "远端同步说明",
        systemPrompt: "sys",
        futureVoiceProfile: { voice: "nova-3", speed: 1.1 },
      },
    ],
    memories: [],
    skills: [],
    mcpServers: [],
    playbooks: [],
    schedules: [],
    watchers: [],
    githubWatchers: [],
    connectors: { endpoints: [], bindings: [] },
    microTools: [],
    futureCustomWorkflowsV9: [{ id: "wf_1", enabled: true }],
  };

  const fileMap = new Map([
    ["workspace.json", Buffer.from(JSON.stringify(remoteWorkspace), "utf8")],
  ]);

  // Pull (with syncOptions enabled) -> unknown fields captured in SQLite
  await restoreWorkspaceBackupV2FromFileMap(store, {
    fileMap,
    conflictMode: "overwrite",
    syncOptions: { preserveLocalPaths: true },
  });

  // Local older client edits a known field on the agent
  store.workspace.upsertAgent({
    id: agent.id,
    orgId: org.id,
    name: "架构师",
    slug: "architect",
    description: "本机旧版修改后的简介",
  }, now + 500);

  // Push -> collectWorkspaceBackupV2Entries merges preserved unknown fields back without losing local edit
  const exported = await collectWorkspaceBackupV2Entries(store);
  const exportedWorkspace = exported.workspace;
  const exportedOrg = exportedWorkspace.organizations.find((o) => o.slug === "rd-space");
  const exportedAgent = exportedWorkspace.agents.find((a) => a.slug === "architect");

  assert.equal(exportedOrg.futureBillingTier, "team-enterprise");
  assert.equal(exportedAgent.description, "本机旧版修改后的简介");
  assert.deepEqual(exportedAgent.futureVoiceProfile, { voice: "nova-3", speed: 1.1 });
  assert.deepEqual(exportedWorkspace.futureCustomWorkflowsV9, [{ id: "wf_1", enabled: true }]);
});

test("multi-device sync blocks with SyncSchemaTooNewError when peer minReaderVersion exceeds supported version and never overwrites", async (t) => {
  // Unit check of checkRemoteSyncCompat
  assert.equal(checkRemoteSyncCompat({ schemaVersion: 3, minReaderVersion: 3 }).action, "compatible");
  assert.equal(checkRemoteSyncCompat({ schemaVersion: 4, minReaderVersion: 3 }).action, "compatible");
  assert.equal(checkRemoteSyncCompat({ schemaVersion: 2 }).action, "skip_legacy");
  const blocked = checkRemoteSyncCompat({
    schemaVersion: 4,
    minReaderVersion: 4,
    deviceId: "dev_future",
    deviceName: "New MacBook",
    appVersion: "0.9.0",
  });
  assert.equal(blocked.action, "block_upgrade_required");
  assert.ok(blocked.error instanceof SyncSchemaTooNewError);
  assert.match(blocked.error.message, /New MacBook/);
  assert.match(blocked.error.message, /0\.9\.0/);

  // Integration check with folder sync driver: older client must pause & NOT push
  const { dir: dataDir, onCleanup } = createTemporaryDirectory(t, "keyline-compat-p23-");
  const { dir: syncDir } = createTemporaryDirectory(t, "keyline-compat-sync-");
  const store = new AgentStore(dataDir);
  onCleanup(() => store.close());

  updateBackupSyncConfig(store, {
    syncMode: "folder",
    syncFolderPath: syncDir,
    autoSyncEnabled: false,
  });

  // Write a future peer manifest with minReaderVersion = 4 into syncDir/devices/dev_future/manifest.json
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  mkdirSync(join(syncDir, "devices", "dev_future"), { recursive: true });
  writeFileSync(
    join(syncDir, "devices", "dev_future", "manifest.json"),
    JSON.stringify({
      schemaVersion: 4,
      minReaderVersion: 4,
      appVersion: "0.9.0",
      app: "keyline",
      deviceId: "dev_future",
      deviceName: "Future Mac",
      platform: "darwin",
      arch: "arm64",
      updatedAt: Date.now(),
      includesThreads: true,
      includesSecrets: false,
      counts: {},
      files: {},
    }),
    "utf8",
  );

  const syncRes = await runWorkspaceByoSync(store, "both");
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.pushed, false);
  assert.equal(syncRes.pulled, false);
  assert.equal(syncRes.errorCode, "SYNC_SCHEMA_TOO_NEW");
  assert.match(syncRes.message, /Future Mac/);
  assert.match(syncRes.message, /请先升级本机 Keyline/);

  // Verify this older device aborted BEFORE writing its own manifest into syncDir
  const myCfg = updateBackupSyncConfig(store, {});
  assert.equal(existsSync(join(syncDir, "devices", myCfg.deviceId, "manifest.json")), false);
});

test("version-compat enforces minAppVersion and schemaVersion across .kpack, .ktool, .kplugin, and .keyline-backup", async (t) => {
  assert.equal(satisfiesVersionRequirement("0.4.0", ">=0.4.0"), true);
  assert.equal(satisfiesVersionRequirement("0.4.0", ">=0.5.0"), false);
  assert.equal(satisfiesVersionRequirement("0.4.2", "^0.4.0"), true);
  assert.equal(satisfiesVersionRequirement("0.4.2", "~0.4.0"), true);
  assert.equal(satisfiesVersionRequirement("0.5.0", "~0.4.0"), false);
  assert.throws(
    () => assertAppVersionCompatible({ minAppVersion: "0.9.0", currentAppVersion: "0.4.0", itemLabel: "测试包" }),
    IncompatibleAppVersionError,
  );

  // 1. .ktool manifest rejects unsupported schemaVersion > 2 and engines.keyline > current
  assert.throws(
    () => validateMicroToolManifest({
      schemaVersion: 3,
      slug: "future-tool",
      title: "未来小工具",
      entry: "command.mjs",
      permissions: [],
    }),
    /需要更新版本的 Keyline/,
  );
  assert.throws(
    () => validateMicroToolManifest({
      schemaVersion: 2,
      slug: "future-tool",
      title: "未来小工具",
      engines: { keyline: ">=0.9.0" },
      entry: "command.mjs",
      permissions: [],
    }),
    IncompatibleAppVersionError,
  );

  // 2. .kplugin manifests support v1 through v4. A future schema and unsupported engine still fail closed.
  assert.throws(
    () => validateKeylinePluginManifest({
      schemaVersion: 5,
      kind: "plugin",
      slug: "future-plugin",
      name: "未来插件",
      version: "1.0.0",
      category: "developer",
      tagline: "test",
      runtime: { mode: "daemon", transport: "stdio", entry: "index.mjs", permissions: [] },
      contributes: {},
    }),
    /需要更新版本的 Keyline/,
  );
  assert.throws(
    () => validateKeylinePluginManifest({
      schemaVersion: 1,
      kind: "plugin",
      slug: "future-plugin",
      name: "未来插件",
      version: "1.0.0",
      category: "developer",
      tagline: "test",
      engines: { keyline: ">=0.9.0" },
      runtime: { mode: "daemon", transport: "stdio", entry: "index.mjs", permissions: [] },
      contributes: {},
    }),
    IncompatibleAppVersionError,
  );

  // 3. .kpack archive rejects schemaVersion > 1 and minAppVersion > current
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-compat-p23-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const makeKpack = (override) => createZipArchive([
    {
      name: "manifest.json",
      data: Buffer.from(JSON.stringify({
        format: KPACK_FORMAT_V1,
        id: "pack_1",
        slug: "demo-pack",
        kind: "bundle",
        title: "未来模板包",
        summary: "desc",
        category: "engineering",
        tags: [],
        version: "1.0.0",
        createdAt: Date.now(),
        appVersion: "0.9.0",
        counts: { partners: 0, playbooks: 0, tools: 0, skills: 0, automations: 0 },
        securitySummary: { hasElevatedPermissions: false, permissions: [], externalUrls: [], sanitizedCount: 0 },
        contents: { partners: [], playbooks: [], tools: [], skills: [], automations: [] },
        ...override,
      }), "utf8"),
    },
  ]);

  assert.throws(() => inspectKpackArchive(store, makeKpack({ schemaVersion: 2 })), /需要更新版本的 Keyline/);
  assert.throws(() => inspectKpackArchive(store, makeKpack({ minAppVersion: "0.9.0" })), IncompatibleAppVersionError);

  // 4. .keyline-backup archive rejects schemaVersion > 2 and minAppVersion > current
  const validBackup = await exportFullWorkspaceBackupArchive(store);
  assert.ok(validBackup.manifest.appVersion);

  const wsBuf = Buffer.from(JSON.stringify(validBackup.workspace), "utf8");
  const makeBackup = (override) => createZipArchive([
    {
      name: "manifest.json",
      data: Buffer.from(JSON.stringify({
        schemaVersion: 2,
        app: "keyline",
        exportedAt: Date.now(),
        sourceHomeDir: "/tmp",
        redactedSecrets: true,
        hasEncryptedSecrets: false,
        counts: validBackup.manifest.counts,
        checksums: { "workspace.json": sha256Hex(wsBuf) },
        ...override,
      }), "utf8"),
    },
    { name: "workspace.json", data: wsBuf },
  ]);

  assert.throws(
    () => inspectFullWorkspaceBackupArchive({ buffer: makeBackup({ schemaVersion: 3 }) }),
    /更新版 Keyline/,
  );
  assert.throws(
    () => inspectFullWorkspaceBackupArchive({ buffer: makeBackup({ minAppVersion: "0.9.0" }) }),
    IncompatibleAppVersionError,
  );
});

test("version-compat extracts, merges, formats, and propagates plugin minAppVersion across manifest and .kplugin inspect", async (t) => {
  assert.equal(extractMinAppVersion({ enginesKeyline: ">=0.4.3" }), "0.4.3");
  assert.equal(extractMinAppVersion({ minAppVersion: "0.4.1", enginesKeyline: ">=0.4.3 <1.0.0" }), "0.4.3");
  assert.equal(extractMinAppVersion({ enginesKeyline: ">=0.4.0 || >=0.5.0" }), "0.4.0");
  assert.equal(maxMinAppVersion(["0.4.0", undefined, "0.4.3", "0.4.1"]), "0.4.3");
  assert.equal(formatMinAppVersionLabel(">=0.4.3"), "Keyline ≥ 0.4.3");

  const validManifest = validateKeylinePluginManifest({
    schemaVersion: 1,
    kind: "plugin",
    slug: "compat-demo",
    name: "兼容演示插件",
    version: "1.0.0",
    category: "developer",
    tagline: "test minAppVersion propagation",
    engines: { keyline: ">=0.4.3" },
    runtime: { mode: "daemon", transport: "stdio", entry: "index.mjs", permissions: [] },
    contributes: {},
  });
  assert.equal(validManifest.minAppVersion, "0.4.3");
  assert.equal(validManifest.engines?.keyline, ">=0.4.3");

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-kplugin-minver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const kpluginZip = createZipArchive([
    {
      name: "manifest.json",
      data: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: "plugin",
        slug: "compat-demo",
        name: "兼容演示插件",
        version: "1.0.0",
        category: "developer",
        tagline: "test minAppVersion propagation",
        engines: { keyline: ">=0.4.3" },
        runtime: { mode: "daemon", transport: "stdio", entry: "index.mjs", permissions: [] },
        contributes: {},
      }), "utf8"),
    },
    { name: "index.mjs", data: Buffer.from("export default {};", "utf8") },
  ]);
  const preview = inspectKpackArchive(store, kpluginZip);
  assert.equal(preview.manifest.minAppVersion, "0.4.3");
  assert.equal(preview.manifest.engines?.keyline, ">=0.4.3");
  assert.equal(preview.manifest.contents.plugins?.[0]?.minAppVersion, "0.4.3");
  assert.equal(preview.pluginPreviews["compat-demo"]?.minAppVersion, "0.4.3");
  assert.equal(preview.pluginPreviews["compat-demo"]?.enginesKeyline, ">=0.4.3");
});
