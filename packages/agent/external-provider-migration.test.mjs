import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { packageDigest, verifyProviderPackage } from "./connectors/provider-loader.ts";
import { migrateConnectorProviders } from "./connectors/provider-migration.ts";
import { providers, replaceProvider } from "./connectors/provider-runtime.ts";
import { historicalProviderPins, providerPins } from "./connectors/provider-trust.ts";
// Deliberately resolve the archives without loading the preinstalled test fixture.
import { providerPacks as directory } from "./connectors/provider-test-packs.mjs";
import { buildChecksumsDocument, createZipArchive, extractZipArchive, sha256Hex } from "./ktool-zip.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { KeylinePluginRegistry } from "./plugins/plugin-registry.ts";
import { AgentStore } from "./store.ts";

const credentials = {
  feishu: { appId: "test-app", appSecret: "test-only" },
  github: { githubToken: "test-only" },
  wechat: { botToken: "test-only" },
  wecom: { botId: "test-bot", botSecret: "test-only" },
  dingtalk: { clientId: "test-client", clientSecret: "test-only" },
  webhook: { webhookUrl: "https://example.invalid/hooks", webhookSecret: "test-only" },
};
const platforms = Object.keys(credentials).sort();
const slug = id => "keyline-provider-" + id;
const archive = id => readFileSync(join(directory, slug(id) + ".kplugin"));

function dataFolder(t) {
  const root = mkdtempSync(join(tmpdir(), "keyline-provider-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Simulate a restart between each step. The real desktop runs one agent process
// per installation, so no previously loaded module should mask a failed import.
async function open(dataDir, vault, run) {
  assert.equal(providers.length, 0);
  const store = new AgentStore(dataDir);
  const writes = [];
  const manager = new ConnectorManager({
    store: store.connectors,
    getAgentName: id => store.workspace.getAgent(id).name,
    getAgentOrgId: id => store.workspace.getAgent(id).orgId,
    hostSecretGet: async key => vault.get(key) ?? null,
    hostSecretSet: async key => { writes.push(key); },
    hostSecretDelete: async key => { writes.push(key); },
    fetchImpl: async () => { throw new Error("Migration should not contact a provider"); },
  });
  try {
    await run(store, manager);
    assert.deepEqual(writes, [], "migration and package lifecycle must leave credential storage alone");
  } finally {
    manager.close();
    for (const provider of [...providers]) replaceProvider(provider.meta.platform);
    store.close();
  }
}

async function load(store, manager, check) {
  const registry = new KeylinePluginRegistry({ dataDir: store.dataDir, connectorManager: manager });
  try {
    registry.loadInstalledPlugins();
    await check(registry);
  } finally {
    await registry.stopAll();
  }
}

function seed(store, vault, ids) {
  const org = store.workspace.upsertOrganization({ name: "Migration fixture" });
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "Legacy partner", description: "Migration fixture" });
  for (const [i, platform] of ids.entries()) {
    const id = platform + "-" + i;
    const channel = store.workspace.createChannel({
      orgId: org.id, kind: "direct", title: "History " + id, primaryAgentId: agent.id,
    });
    const sourceKind = platform === "github" || platform === "webhook" ? "feed" : "owner_dm";
    const { endpoint } = store.connectors.upsertPartnerConnector({
      platform, agentId: agent.id, label: "Legacy " + id, enabled: false,
      identityKind: platform === "github" ? "user_oauth" : "bot",
      externalAppId: "app-" + id, endpointId: "ep:" + id, outboundPolicy: "read_only",
      config: { ownerCanonicalIds: ["owner-" + id] },
      modes: [sourceKind === "feed" ? "observe_and_digest" : "interactive"],
    });
    const endpointId = endpoint.id;
    assert.equal(endpoint.credentialKey, "connector:" + endpointId);
    vault.set(endpoint.credentialKey, JSON.stringify(credentials[platform] ?? { apiToken: "test-only" }));
    const link = store.connectors.upsertChannelLink({
      channelId: channel.id, agentId: agent.id, endpointId, platform, externalChatId: "chat-" + id,
      sourceKind, trustScope: sourceKind === "feed" ? "untrusted_external" : "owner", externalTitle: "Chat " + id,
    });
    store.connectors.recordEventIdempotent({
      endpointId, channelLinkId: link.id, externalEventId: "event-" + id,
      sourceKind, triageLevel: "P2", text: "Previous message " + id,
    });
    store.connectors.setCursor(endpointId, "last_seen", "cursor-" + id);
    const source = platform === "github" ? { kind: "github_repo", endpointId, repo: "example/demo" }
      : platform === "feishu" ? { kind: "feishu_bitable", endpointId, urlOrToken: "example-base" }
      : { kind: "connector_event", endpointId, platform, externalChatId: link.externalChatId };
    store.signalFlows.upsertFlow({
      orgId: org.id, title: "Previous flow " + id, source, enabled: true,
      target: { kind: "create_matter", ownerAgentId: agent.id },
    });
  }
}

function snapshot(store) {
  const accounts = store.connectors.listEndpoints().sort((a, b) => a.id.localeCompare(b.id)).map(endpoint => ({
    endpoint,
    bindings: store.connectors.listBindingsForEndpoint(endpoint.id),
    links: store.connectors.listChannelLinksForEndpoint(endpoint.id),
    events: store.connectors.listEvents({ endpointId: endpoint.id }),
    cursor: store.connectors.getCursor(endpoint.id, "last_seen"),
  }));
  const flows = store.signalFlows.listFlows().sort((a, b) => a.id.localeCompare(b.id));
  return { accounts, flows };
}

test("a fresh account installs nothing, and an unavailable pack can be retried without changing legacy data", async t => {
  const dir = dataFolder(t);
  await open(dir, new Map(), async (store, manager) => {
    const fresh = await migrateConnectorProviders(store, { directory });
    assert.deepEqual(fresh.installed, []);
    await load(store, manager, registry => assert.deepEqual(registry.listPlugins(), []));
  });
  const legacyDir = dataFolder(t);
  const vault = new Map();
  await open(legacyDir, vault, async (store, manager) => {
    seed(store, vault, ["wechat", "ext:agent-wechat"]);
    const before = snapshot(store);
    const empty = join(legacyDir, "empty");
    mkdirSync(empty);
    const missing = await migrateConnectorProviders(store, { directory: empty });
    assert.deepEqual(missing.missing, ["wechat"]);
    assert.deepEqual(missing.installed, []);
    assert.deepEqual(snapshot(store), before);
    const requests = [];
    const download = async id => {
      requests.push(id);
      return archive(requests.length === 1 ? "wecom" : "wechat");
    };
    const wrong = await migrateConnectorProviders(store, { directory: empty, download });
    assert.deepEqual(wrong.missing, ["wechat"]);
    assert.deepEqual(wrong.installed, []);
    const result = await migrateConnectorProviders(store, { directory: empty, download });
    assert.deepEqual(requests, [slug("wechat"), slug("wechat")]);
    assert.deepEqual(result.installed, ["wechat"]);
    await load(store, manager, registry => {
      assert.deepEqual(registry.listPlugins().map(p => p.slug), [slug("wechat")]);
      assert.deepEqual(snapshot(store), before);
    });
  });
});

test("six native providers retain accounts, original secret keys, bindings, messages, cursors and automation across restarts", async t => {
  const dir = dataFolder(t);
  const vault = new Map();
  let before;
  await open(dir, vault, async store => {
    seed(store, vault, [...platforms, "wechat"]);
    before = snapshot(store);
    assert.equal(before.accounts.length, 7);
    assert.equal(before.flows.length, 7);
  });

  await open(dir, vault, async (store, manager) => {
    const result = await migrateConnectorProviders(store, { directory });
    assert.deepEqual([...result.installed].sort(), platforms);
    assert.deepEqual(result.missing, []);
    await load(store, manager, async registry => {
      assert.deepEqual(registry.listPlugins().map(p => p.slug).sort(), platforms.map(slug));
      for (const id of platforms) {
        const entry = registry.getPlugin(slug(id));
        assert.equal(entry.enabled, true, id);
        assert.equal(entry.checksumVerified, true, id);
        assert.equal(manager.tryGetPlugin(id)?.platform, id);
        assert.equal(manager.getPlatformMeta(id)?.pluginSlug, slug(id));
      }
      const bindings = await manager.listPartnerConnectors();
      assert.equal(bindings.length, vault.size);
      assert.ok(bindings.every(({ endpoint }) => endpoint.hasSecret && !endpoint.enabled));
      assert.deepEqual(snapshot(store), before);
      for (const id of platforms) await registry.togglePlugin(slug(id), false);
    });
  });

  await open(dir, vault, async (store, manager) => {
    assert.deepEqual((await migrateConnectorProviders(store, { directory })).installed, []);
    await load(store, manager, async registry => {
      for (const id of platforms) {
        assert.equal(registry.getPlugin(slug(id))?.enabled, false);
        assert.equal(manager.hasPlatform(id), false);
        await registry.uninstallPlugin(slug(id));
      }
      assert.deepEqual(snapshot(store), before);
    });
  });

  await open(dir, vault, async (store, manager) => {
    assert.deepEqual((await migrateConnectorProviders(store, { directory })).installed, []);
    await load(store, manager, async registry => {
      assert.deepEqual(registry.listPlugins(), []);
      for (const id of platforms) {
        await registry.importPlugin({ archiveBuffer: archive(id), enable: true });
        assert.equal(manager.tryGetPlugin(id)?.platform, id);
      }
      assert.deepEqual(snapshot(store), before);
      assert.ok((await manager.listPartnerConnectors()).every(({ endpoint }) => endpoint.hasSecret));
    });
  });
});

test("reviewed historical providers load only for their existing installation and upgrade in place", async t => {
  // Simulate a host update in this test process without shipping an old executable.
  const index = providerPins.findIndex(pin => pin.id === "github");
  const current = providerPins[index];
  const next = archive(current.id);
  const entries = extractZipArchive(next);
  verifyProviderPackage(current.slug, current.id, entries);
  const files = entries.filter(e => e.name !== "checksums.json");
  const manifest = files.find(e => e.name === "manifest.json");
  const release = JSON.parse(manifest.data);
  manifest.data = Buffer.from(JSON.stringify({ ...release, version: "0.9.0" }));
  files.push({ name: "checksums.json", data: Buffer.from(JSON.stringify(buildChecksumsDocument(files))) });
  const old = createZipArchive(files);
  const previous = { ...current, digest: packageDigest(files), sha256: sha256Hex(old) };
  const historySize = historicalProviderPins.length;
  t.after(() => {
    providerPins[index] = current;
    historicalProviderPins.length = historySize;
  });
  const dir = dataFolder(t);
  const vault = new Map();
  providerPins[index] = previous;
  await open(dir, vault, async (store, manager) => {
    seed(store, vault, [current.id]);
    await load(store, manager, registry => registry.importPlugin({ archiveBuffer: old }));
  });

  providerPins[index] = current;
  historicalProviderPins.push(previous);
  assert.throws(() => verifyProviderPackage(current.slug, current.id, files, current.digest), /无法验证连接器插件/);
  const modified = files.map(f => f === manifest ? { ...f, data: Buffer.concat([f.data, Buffer.from("\n")]) } : f);
  assert.throws(() => verifyProviderPackage(current.slug, current.id, modified, packageDigest(modified)), /无法验证连接器插件/);
  await open(dir, vault, async (store, manager) => {
    const before = snapshot(store);
    assert.deepEqual(await migrateConnectorProviders(store, { directory }), { installed: [], missing: [] });
    await load(store, manager, async registry => {
      assert.equal(manager.getPlatformMeta(current.id)?.pluginVersion, "0.9.0");
      await assert.rejects(registry.importPlugin({ archiveBuffer: old }), /无法验证连接器插件/);
      await registry.togglePlugin(current.slug, false);
      const upgraded = await registry.importPlugin({ archiveBuffer: next });
      assert.equal(upgraded.enabled, false);
      assert.equal(manager.hasPlatform(current.id), false);
      await registry.togglePlugin(current.slug, true);
      assert.equal(manager.getPlatformMeta(current.id)?.pluginVersion, release.version);
      assert.deepEqual(snapshot(store), before);
    });
  });
});

test("provider lifecycle retires only same-slug grants and pending approvals, preserving accounts and watchers", async t => {
  for (const change of ["disable", "upgrade", "uninstall"]) {
    const dataDir = dataFolder(t);
    const vault = new Map();
    await open(dataDir, vault, async (store, manager) => {
      const ids = ["github", "feishu", "webhook"];
      seed(store, vault, ids);
      const before = snapshot(store);
      const watcher = store.background.createGitHubWatcher({
        title: "Existing watcher", endpointId: "ep:github-0", repo: "example/demo",
      }, Date.now());
      // Restore a previous session. The Feishu and Webhook capability IDs predate
      // independent provider packages and differ from their distribution slugs.
      const actions = [slug("github"), "builtin-feishu", "builtin-webhook"].map((slug, i) => ({
        slug, endpointId: "ep:" + ids[i] + "-" + i, agentId: "owner", actionId: "send", revision: "previous",
      }));
      const journal = join(dataDir, "capability-journal.json");
      writeFileSync(journal, JSON.stringify({
        version: 1, grants: actions,
        receipts: actions.map(a => ({ ...a, id: a.slug, risk: "send", status: "pending" })),
      }));
      const registry = new KeylinePluginRegistry({
        dataDir, connectorManager: manager, onCapabilityRetired: (...args) => host.retire(...args),
      });
      const host = new CapabilityHost({ store, connectors: manager, registry, mcp: { close() {} } });
      try {
        for (const id of ids) await registry.importPlugin({ archiveBuffer: archive(id) });
        assert.equal(host.runtime.upgradeImpact(slug("github"))?.pending, 1);
        for (const id of ids) {
          if (change === "upgrade") await registry.importPlugin({ archiveBuffer: archive(id) });
          if (change === "uninstall") await registry.uninstallPlugin(slug(id));
          if (change === "disable") {
            await registry.togglePlugin(slug(id), false);
            await registry.togglePlugin(slug(id), true);
          }
        }
        const saved = JSON.parse(readFileSync(journal, "utf8"));
        assert.deepEqual(saved.grants, actions.slice(1), change);
        assert.deepEqual(saved.receipts.map(r => r.status), ["rejected", "pending", "pending"], change);
        assert.deepEqual(host.runtime.pendingActions(slug("github"), "owner"), change === "upgrade" ? ["send"] : []);
        assert.deepEqual(snapshot(store), before);
        assert.deepEqual(store.background.githubWatcher(watcher.id), watcher);
      } finally {
        host.close();
        await registry.stopAll();
      }
    });
  }
});

test("a changed package with matching slug and regenerated internal checksums cannot replace a trusted provider", async t => {
  const dir = dataFolder(t);
  const vault = new Map();
  await open(dir, vault, async (store, manager) => {
    seed(store, vault, ["wechat"]);
    const before = snapshot(store);
    await migrateConnectorProviders(store, { directory });
    await load(store, manager, async registry => {
      const current = manager.tryGetPlugin("wechat");
      assert.equal(current?.platform, "wechat");
      const entries = extractZipArchive(archive("wechat")).filter(e => e.name !== "checksums.json");
      const ui = entries.find(e => e.name === "ui/index.json");
      ui.data = Buffer.concat([ui.data, Buffer.from("\n")]);
      const changed = createZipArchive([...entries, {
        name: "checksums.json", data: Buffer.from(JSON.stringify(buildChecksumsDocument(entries))),
      }]);
      await assert.rejects(registry.importPlugin({ archiveBuffer: changed }), /无法验证连接器插件|未受信/);
      assert.equal(manager.tryGetPlugin("wechat"), current);
      assert.deepEqual(snapshot(store), before);
    });
  });
});

test("MCP follows each installed provider's legacy fields, QR options and lifecycle", async t => {
  await open(dataFolder(t), new Map(), async (store, manager) => {
    await load(store, manager, async registry => {
      for (const id of platforms) await registry.importPlugin({ archiveBuffer: archive(id), enable: true });
      const agent = store.workspace.listAgents()[0];
      const grant = {
        agent: { ...agent, executionSafetyMode: "workspace_write", mcpPolicy: { partnerAdmin: true } },
        agentId: agent.id, channelId: "channel:general", role: "leader", runId: "fixture",
        unlockedToolsets: new Set(["connectors"]),
      };
      const calls = [];
      const bridge = new LocalMcpBridge(store, {
        connectorCatalog: () => manager.listPlatformCatalog({ includeSidecarProbe: false }),
        onConnectorQrBegin: async input => {
          calls.push(input);
          return { sessionId: "mock", verificationUri: "https://example.invalid/qr" };
        },
        onConnectorUpsert: async input => {
          calls.push(input);
          return store.connectors.upsertPartnerConnector(input);
        },
        onConnectorTest: async input => {
          calls.push(input);
          return { ok: true };
        },
      });
      const schema = async name => (await bridge.handleRpc(grant, "tools/list", {}))
        .tools.find(item => item.name === name).inputSchema.properties;
      const call = async (name, args) => JSON.parse((await bridge.handleRpc(grant, "tools/call", {
        name, arguments: { agentId: agent.id, ...args },
      })).content[0].text);
      try {
        const upsert = await schema("connector_upsert");
        assert.equal(upsert.platform.enum.includes("github"), false);
        assert.deepEqual(upsert.webhookFormat.enum, ["generic", "slack", "discord", "wecom"]);
        for (const key of ["appId", "appSecret", "botId", "botSecret", "botToken", "clientId", "clientSecret", "robotCode"]) {
          assert.equal(upsert.secrets.properties[key]?.type, "string", key);
        }
        assert.deepEqual((await schema("connector_qr")).feishuRegion.enum, ["feishu", "lark"]);
        const lark = await call("connector_qr", { action: "begin", platform: "feishu", feishuRegion: "lark" });
        assert.equal(calls.at(-1).feishuRegion, "lark");
        assert.equal(lark.keylineCard.title, "扫码接入Lark");
        assert.equal(lark.keylineCard.feishuRegion, "lark");
        const chat = await call("connector_qr", { action: "begin", platform: "wechat", feishuRegion: "lark" });
        assert.equal(calls.at(-1).feishuRegion, undefined);
        assert.match(chat.keylineCard.description, /手机微信/);
        await call("connector_upsert", {
          platform: "dingtalk", enabled: false, domain: "https://example.invalid/",
          secrets: { ...credentials.dingtalk, robotCode: "legacy", ...credentials.feishu },
        });
        assert.equal(calls.at(-1).externalAppId, "test-client");
        assert.deepEqual(calls.at(-1).config, { robotCode: "legacy" });
        assert.deepEqual(calls.at(-1).secrets, { ...credentials.dingtalk, robotCode: "legacy" });
        await call("connector_test", { platform: "feishu", domain: "https://example.invalid", secrets: credentials.feishu });
        assert.deepEqual(calls.at(-1).config, { domain: "https://example.invalid" });
        await registry.togglePlugin(slug("feishu"), false);
        assert.equal((await schema("connector_qr")).feishuRegion, undefined);
        assert.equal((await schema("connector_upsert")).secrets.properties.appId, undefined);
        await assert.rejects(call("connector_qr", { action: "begin", platform: "feishu" }));
        await registry.togglePlugin(slug("feishu"), true);
        assert.equal((await schema("connector_qr")).feishuRegion.default, "feishu");
      } finally {
        await bridge.close();
      }
    });
  });
});
