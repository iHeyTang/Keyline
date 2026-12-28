import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { CapabilityRuntime } from "./plugins/capability-runtime.ts";
import { KeylinePluginRegistry, packKeylinePluginDir, validateKeylinePluginManifest } from "./plugins/plugin-registry.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function writeSkillConnectorFixture(dir, slug) {
  mkdirSync(join(dir, "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 3,
    kind: "plugin",
    slug,
    name: "Notion",
    version: "2.5.3",
    author: "Keyline Official",
    tagline: "Notion connector fixture",
    runtime: { mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: ["net:all"] },
    contributes: {
      connectors: [{
        role: "feed",
        capabilities: {
          ingestion: ["pull_poll"],
          identities: ["bot"],
          outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 4000 },
          supportsGroups: false,
          supportsQrOnboarding: false,
          supportsChatDiscovery: false,
          supportsMediaDownload: false,
          supportsTypingIndicator: false,
        },
      }],
      accounts: [{ id: "workspace", title: "Notion", connectorId: "default" }],
      resources: [{ id: "page", title: "页面", account: "workspace" }],
      actions: [{
        id: "page.read",
        title: "读取页面",
        risk: "read",
        resource: "page",
        resourceKey: "pageId",
        account: "workspace",
        handler: "connector.page.read",
        expose: ["agent"],
        inputSchema: { type: "object", properties: { pageId: { type: "string", title: "页面 ID" } }, required: ["pageId"], additionalProperties: false },
      }],
      skills: [{ id: "demo-skill", title: "Demo", path: "skills/demo-skill/SKILL.md", actionIds: ["page.read"] }],
    },
  }, null, 2));
  writeFileSync(join(dir, "bridge.mjs"), "process.stdin.resume();\n");
  writeFileSync(join(dir, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo Notion skill\n---\nUse Notion safely.\n");
}

function writeV1ConnectorFixture(dir, slug) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug,
    name: "Agent WeChat",
    version: "0.2.4",
    author: "Keyline Official",
    tagline: "Agent WeChat fixture",
    runtime: { mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: ["net:localhost"] },
    contributes: {
      connectors: [{
        role: "im_chat",
        capabilities: {
          ingestion: ["pull_poll"],
          identities: ["bot"],
          outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 4000 },
          supportsGroups: true,
          supportsQrOnboarding: true,
          supportsChatDiscovery: true,
          supportsMediaDownload: true,
          supportsTypingIndicator: false,
        },
      }],
    },
  }, null, 2));
  writeFileSync(join(dir, "bridge.mjs"), "process.stdin.resume();\n");
}

test("KeylinePluginRegistry migrates legacy official external plugins, data dirs, skill digests and project bindings", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-slug-migrate-");
  const dataDir = join(dir, "data");
  const notionSrc = join(dir, "src-notion");
  const wxSrc = join(dir, "src-wx");
  writeSkillConnectorFixture(notionSrc, "keyline-connector-notion");
  writeV1ConnectorFixture(wxSrc, "agent-wechat");

  const notionArchive = packKeylinePluginDir(notionSrc).archive;
  const wxArchive = packKeylinePluginDir(wxSrc).archive;

  // Simulate pre-migration installation on disk by importing into a fresh registry, then reverting slugs on disk.
  const seed = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  await seed.importPlugin({ archiveBuffer: notionArchive, enable: true });
  await seed.importPlugin({ archiveBuffer: wxArchive, enable: true });
  seed.setProjectPluginSettings("proj:1", "keyline-connector-notion", "sync", { enabled: true });
  mkdirSync(join(dataDir, "plugins-data", "agent-wechat", "data", "agent-wechat"), { recursive: true });
  writeFileSync(join(dataDir, "plugins-data", "agent-wechat", "data", "agent-wechat", "api-token"), "tok-123\n");
  await seed.stopAll();

  // Reopen triggers automatic idempotent slug migration before loading plugins.
  const migrated = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  onCleanup(() => migrated.stopAll());
  const plugins = migrated.loadInstalledPlugins();
  const slugs = plugins.map((p) => p.slug).sort();
  assert.deepEqual(slugs, ["keyline-agent-wechat", "keyline-notion"]);

  assert.equal(existsSync(join(dataDir, "plugins", "agent-wechat")), false);
  assert.equal(existsSync(join(dataDir, "plugins", "keyline-agent-wechat", "manifest.json")), true);
  assert.equal(existsSync(join(dataDir, "plugins", "keyline-connector-notion")), false);
  assert.equal(existsSync(join(dataDir, "plugins", "keyline-notion", "manifest.json")), true);
  assert.equal(
    readFileSync(join(dataDir, "plugins-data", "keyline-agent-wechat", "data", "agent-wechat", "api-token"), "utf8"),
    "tok-123\n",
  );
  assert.deepEqual(migrated.getProjectPluginSettings("proj:1", "keyline-notion"), { sync: { enabled: true } });

  // Skill integrity digest must have been recomputed so capability skills continue loading.
  const skills = migrated.listCapabilitySkills("keyline-notion");
  assert.equal(skills.length, 1);
  assert.equal(skills[0].id, "demo-skill");

  // Reopening a second time is a no-op and preserves everything.
  await migrated.stopAll();
  const reopened = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  onCleanup(() => reopened.stopAll());
  assert.deepEqual(reopened.loadInstalledPlugins().map((p) => p.slug).sort(), ["keyline-agent-wechat", "keyline-notion"]);
  assert.equal(reopened.listCapabilitySkills("keyline-notion").length, 1);
});

test("CapabilityRuntime migrates legacy official connector slugs in capability-journal.json", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-journal-migrate-");
  writeFileSync(join(dir, "capability-journal.json"), JSON.stringify({
    version: 1,
    disabledSkills: [{ slug: "keyline-connector-notion", id: "notion-page", agentId: "agent:1" }],
    reauthorize: [{ slug: "keyline-connector-slack", agentId: "agent:1", actionId: "thread.reply", accountKey: "a".repeat(64) }],
    review: [{ slug: "keyline-connector-linear", agentId: "agent:1", endpointId: "ep:1", actionId: "issue.read", grantedAt: 1 }],
    grants: [],
    receipts: [],
  }));

  const runtime = new CapabilityRuntime({
    dataDir: dir,
    bindings: () => [],
    resolveProject: () => undefined,
  });
  onCleanup(() => runtime.close());
  assert.equal(runtime.skillEnabled("keyline-notion", "notion-page", "agent:1"), false);
  assert.deepEqual(runtime.pendingActions("keyline-slack", "agent:1"), ["thread.reply"]);
  assert.deepEqual(runtime.pendingActions("keyline-linear", "agent:1"), ["issue.read"]);
  const persisted = JSON.parse(readFileSync(join(dir, "capability-journal.json"), "utf8"));
  assert.equal(persisted.disabledSkills[0].slug, "keyline-notion");
});

test("ConnectorManager reuses existing migrated channel_id instead of splitting conversation history", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-channel-continuity-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const org = store.workspace.upsertOrganization({ name: "迁移测试", activate: true });
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "助手" });
  const endpoint = store.connectors.upsertEndpoint({
    endpointId: "ep:ext:agent-wechat:legacy1",
    platform: "ext:keyline-agent-wechat",
    label: "微信（Agent WeChat）",
    enabled: true,
  });
  store.connectors.updateEndpointIdentity(endpoint.id, { externalAppId: "acct-1", externalActorId: "wxid_self" });
  store.connectors.rememberChatOrigin(store.connectors.getEndpoint(endpoint.id));
  store.connectors.upsertPartnerConnector({
    agentId: agent.id,
    endpointId: endpoint.id,
    platform: "ext:keyline-agent-wechat",
    label: "微信（Agent WeChat）",
    enabled: true,
    modes: ["interactive"],
    scope: { allowDm: true, dmPolicy: "open", groupPolicy: "disabled", typingReaction: false },
  });
  const legacyChannelId = "ext:ext:agent-wechat:175e3b0d6d6b98";
  store.workspace.createChannel({
    id: legacyChannelId,
    orgId: org.id,
    title: "[微信插件] 余闲",
    kind: "direct",
    primaryAgentId: agent.id,
  });
  store.connectors.upsertChannelLink({
    channelId: legacyChannelId,
    agentId: agent.id,
    endpointId: endpoint.id,
    platform: "ext:keyline-agent-wechat",
    externalChatId: "wxid_friend_1",
    sourceKind: "peer_dm",
    trustScope: "trusted_external",
    externalTitle: "[微信插件] 余闲",
  });

  const triggered = [];
  const manager = new ConnectorManager({
    store: store.connectors,
    getAgentOrgId: () => org.id,
    getAgentName: () => agent.name,
    ensureChannelRecord: (input) => {
      try {
        return store.workspace.getChannel(input.id);
      } catch {
        return store.workspace.createChannel({ ...input, kind: "direct" });
      }
    },
    onTriggerPartnerTurn: async (req) => {
      triggered.push(req.channelId);
      return { runId: "run:1" };
    },
    hostSecretGet: async () => null,
    hostSecretSet: async () => {},
    hostSecretDelete: async () => {},
  });
  onCleanup(() => manager.close());
  manager.registerPlugin({
    platform: "ext:keyline-agent-wechat",
    capabilities: { outbound: { canReply: true, supportsThreads: false } },
    async send() { return { externalMessageId: "sent-1", chunksSent: 1 }; },
  });

  await manager.handleInboundEvent({
    endpointId: endpoint.id,
    platform: "ext:keyline-agent-wechat",
    externalEventId: "msg-after-migration-1",
    externalMessageId: "msg-after-migration-1",
    externalChatId: "wxid_friend_1",
    externalTitle: "[微信插件] 余闲",
    sourceKind: "peer_dm",
    senderOpenId: "wxid_friend_1",
    senderName: "余闲",
    senderType: "user",
    text: "迁移后第一条消息",
    mentions: [],
    mentionsBotSelf: true,
    mentionsAll: false,
    timestamp: Date.now(),
  });

  assert.deepEqual(triggered, [legacyChannelId]);
  const links = store.connectors.listChannelLinksForEndpoint(endpoint.id);
  assert.equal(links.length, 1);
  assert.equal(links[0].channelId, legacyChannelId);
});

test("legacy in-process contributes.provider manifests are rejected and skipped safely on startup", async (t) => {
  assert.throws(
    () => validateKeylinePluginManifest({
      schemaVersion: 3,
      kind: "plugin",
      slug: "keyline-github",
      name: "GitHub",
      shortName: "GitHub",
      version: "1.4.1",
      category: "开发协作",
      tagline: "legacy",
      riskLevel: "elevated",
      runtime: { mode: "sandbox-fn", transport: "stdio", entry: "provider.cjs", permissions: ["net:all"] },
      contributes: { provider: { id: "github", entry: "provider.cjs" } },
    }),
    /已停止支持主进程内 provider 加载/,
  );

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-legacy-provider-skip-");
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "plugins", "keyline-provider-github"), { recursive: true });
  writeFileSync(join(dataDir, "plugins", "keyline-provider-github", "manifest.json"), JSON.stringify({
    schemaVersion: 3,
    kind: "plugin",
    slug: "keyline-provider-github",
    name: "GitHub",
    shortName: "GitHub",
    version: "1.4.0",
    category: "开发协作",
    tagline: "legacy",
    riskLevel: "elevated",
    runtime: { mode: "sandbox-fn", transport: "stdio", entry: "provider.cjs", permissions: ["net:all"] },
    contributes: { provider: { id: "github", entry: "provider.cjs" } },
  }));
  writeFileSync(join(dataDir, "plugins", "registry.json"), JSON.stringify({
    version: 1,
    plugins: {
      "keyline-provider-github": {
        slug: "keyline-provider-github",
        enabled: true,
        installedAt: 1,
        updatedAt: 1,
        checksumVerified: true,
        fileCount: 1,
        totalBytes: 1,
      },
    },
  }));
  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  onCleanup(() => registry.stopAll());
  const loaded = registry.loadInstalledPlugins();
  assert.equal(loaded.length, 0);
});
