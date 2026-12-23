import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import {
  resolveSidecarExecutable,
  sidecarManagedBinDir,
} from "./connectors/external-connector-adapter.ts";
import { QrOnboardingService } from "./connectors/qr-onboarding.ts";
import { platformDisplayName } from "./connectors/outbound-renderer.ts";
import { isImChatPlatform } from "./connectors/types.ts";
import { createZipArchive } from "./ktool-zip.ts";
import {
  KeylinePluginRegistry,
  packKeylinePluginDir,
  validateKeylinePluginManifest,
} from "./plugins/index.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createHarness(t, opts = {}) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-plugin-conn-");
  const liveChildren = trackChildProcesses(t, dir, onCleanup);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agent = store.workspace.listAgents()[0];
  const triggers = [];
  const logs = [];
  const manager = new ConnectorManager({
    store: store.connectors,
    getAgentName: (id) => store.workspace.getAgent(id).name,
    getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
    ensureChannelRecord: (input) => {
      try {
        store.workspace.getChannel(input.id);
      } catch {
        store.workspace.createChannel({
          id: input.id,
          orgId: input.orgId,
          kind: "direct",
          title: input.title,
          description: input.description,
          primaryAgentId: input.primaryAgentId,
          memberAgentIds: [input.primaryAgentId],
        });
      }
    },
    onTriggerPartnerTurn: async (payload) => {
      triggers.push(payload);
      if (opts.onTrigger) return opts.onTrigger(payload);
      return { replyText: `收到：${payload.event.text}` };
    },
    onRequestExternalSendApproval: opts.onApproval ?? (() => {}),
  });
  onCleanup(() => manager.close());
  const registry = new KeylinePluginRegistry({
    dataDir: dir,
    connectorManager: manager,
    disableSandbox: opts.disableSandbox ?? true,
    onLog: (slug, level, message) => logs.push({ slug, level, message }),
  });
  onCleanup(() => registry.stopAll({ preserveDetachedSidecars: false }));
  return { dir, store, agent, manager, registry, triggers, logs, liveChildren };
}

function groupReplyHarness(t, outboundPolicy) {
  const approvals = [];
  const actions = [];
  const { store, agent, manager } = createHarness(t, {
    onApproval: (approval) => approvals.push(approval),
    onTrigger: ({ event }) => ({
      replyText: event.text === "attachment" ? " " : event.text,
      ...(event.text === "attachment" ? { attachments: [{ kind: "file", name: "file", base64: "YQ==" }] } : {}),
      alreadySentExternally: event.text === "handled",
      groupReplyRunId: event.text === "legacy" ? undefined : `run-${event.text}`,
      onGroupReplySent() {
        actions.push(`marked-${event.text}`);
        if (event.text === "marker-error") throw Error("history unavailable");
      },
    }),
  });
  const platform = "ext:group-reply-test";
  manager.registerPlugin({
    platform,
    capabilities: { outbound: { canReply: true, supportsThreads: true } },
    async send(_ctx, _target, message) {
      if (message.text === "failure") throw Error("send failed");
      actions.push(`sent-${message.text}`);
      return { externalMessageId: "receipt", chunksSent: message.text === "empty" ? 0 : 1 };
    },
  });
  const { endpoint } = store.connectors.upsertPartnerConnector({
    agentId: agent.id, platform, label: "Test", modes: ["interactive"], outboundPolicy,
    scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only", typingReaction: false },
  });
  const receive = (text, sourceKind = "group") => manager.handleInboundEvent({
    platform, endpointId: endpoint.id, sourceKind, externalChatId: sourceKind,
    externalEventId: text, externalMessageId: text, senderOpenId: "peer", text,
    mentions: [], mentionsBotSelf: sourceKind === "group", mentionsAll: false, timestamp: Date.now(),
  });
  return { receive, approvals, actions };
}

test("group replies are marked only after successful automatic text delivery", async (t) => {
  const { receive, actions } = groupReplyHarness(t, "auto_in_allowlist");
  await receive("hello");
  await receive("marker-error");
  await receive("marker-error"); // A duplicate event cannot retry delivery if marking failed.
  await receive("handled");
  await receive("attachment");
  await receive("private", "peer_dm");
  await receive("empty");
  await assert.rejects(receive("failure"), /send failed/);
  assert.deepEqual(actions, ["sent-hello", "marked-hello", "sent-marker-error", "marked-marker-error",
    "sent-", "sent-private", "sent-empty"]);
});

test("only group text drafts carry their originating run into approval", async (t) => {
  const { receive, actions, approvals } = groupReplyHarness(t, "require_approval");
  await receive("hello");
  await receive("attachment");
  await receive("private", "peer_dm");
  await receive("legacy");
  assert.deepEqual(actions, []);
  assert.equal(approvals.length, 4);
  assert.equal(approvals[0].detail.groupReplyRunId, "run-hello");
  for (const approval of approvals.slice(1)) {
    assert.equal("groupReplyRunId" in approval.detail, false);
  }
});

test("read-only groups cannot mark generated replies as delivered", async (t) => {
  const { receive, actions, approvals } = groupReplyHarness(t, "read_only");
  await receive("hello");
  assert.deepEqual(actions, []);
  assert.deepEqual(approvals, []);
});

function packPersonalConnectorFixture(t) {
  const srcDir = makeTempDir("keyline-personal-connector-");
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>';
  writeFileSync(join(srcDir, "icon.svg"), icon);
  writeFileSync(join(srcDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "test-personal-connector",
    name: "Fixture Personal Chat",
    version: "1.0.0",
    category: "Test",
    tagline: "Host connector lifecycle fixture",
    icon: "icon.svg",
    runtime: { mode: "daemon", transport: "stdio", entry: "bridge.mjs", permissions: [] },
    contributes: {
      connectors: [{
        role: "im_chat",
        capabilities: {
          ingestion: ["push_ws"], identities: ["user_oauth"],
          outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 2000 },
          supportsRemoteApproval: true,
          supportsQrOnboarding: true,
        },
        configFields: [{ key: "emitFixtureMessage", label: "Emit fixture message", type: "boolean" }],
      }],
    },
  }));
  writeFileSync(join(srcDir, "bridge.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let polls = 0;
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => emit({ id, result });
  switch (method) {
    case "initialize":
      if (existsSync(join(process.env.KEYLINE_PLUGIN_DATA_DIR, "pause-initialize"))) {
        writeFileSync(join(process.env.KEYLINE_PLUGIN_DATA_DIR, "initialize-started"), "");
        return;
      }
      return reply({ protocolVersion: 1 });
    case "verify":
      return reply({ ok: true, externalAppId: "fixture-account", externalActorId: "fixture-self" });
    case "qr.begin":
      return reply({ sessionId: "fixture-session", verificationUri: "https://example.test/qr", expiresInSeconds: 120, intervalSeconds: 1 });
    case "qr.poll":
      return reply(++polls === 1 ? { status: "pending", scanned: true } : {
        status: "success", credentials: { externalAppId: "fixture-account", ownerOpenId: "fixture-owner" },
      });
    case "stream.start":
      reply({ ok: true });
      if (params.endpoint.config.emitFixtureMessage) {
        emit({ method: "inbound.event", params: { event: {
          externalEventId: "fixture-event", sourceKind: "owner_dm", externalChatId: "fixture-owner",
          senderOpenId: "fixture-owner", text: "Fixture message",
          attachments: [{ kind: "image", name: "fixture.png", mime: "image/png", fileKey: "fixture-media" }],
        } } });
      }
      return;
    case "downloadAttachment":
      return reply({ name: "fixture.png", mime: "image/png", base64: "iVBORw0KGgo=", sizeBytes: 8 });
    case "send":
      if (params.message.text === "Missing receipt") return reply({});
      emit({ method: "cursor.set", params: { key: "fixture-reply", value: JSON.stringify({
        chatId: params.target.externalChatId, text: params.message.text,
      }) } });
      return reply({ externalMessageId: "fixture-reply-id", chunksSent: 1 });
    case "stream.stop":
      return reply({ ok: true });
    default:
      return emit({ id, error: { code: -32601, message: "Unsupported fixture method: " + method } });
  }
});
`);
  const packed = packKeylinePluginDir(srcDir);
  return { ...packed, iconDataUrl: "data:image/svg+xml;base64," + Buffer.from(icon).toString("base64") };
}

test("a personal connector cannot send from a different logged-in account", async (t) => {
  const { store, manager, registry } = createHarness(t);
  const packed = packPersonalConnectorFixture(t);
  await registry.importPlugin({ archiveBuffer: packed.archive });
  const endpoint = store.connectors.upsertEndpoint({
    platform: "ext:test-personal-connector", label: "Other", enabled: true, identityKind: "user_oauth",
    externalAppId: "other-account",
  });
  await assert.rejects(
    manager.sendViaEndpoint(endpoint.id, { externalChatId: "fixture-owner" }, { text: "Must not send" }),
    /账号身份|个人账号|账号不匹配/,
  );
  assert.equal(store.connectors.getCursor(endpoint.id, "fixture-reply"), null);
});

test("full .kplugin connector lifecycle: pack, inspect, SHA-256 import, QR onboarding, live stream, outbound reply, toggle, uninstall", async (t) => {
  const { agent, manager, registry, store, triggers, liveChildren } = createHarness(t);
  const packed = packPersonalConnectorFixture(t);
  const slug = packed.manifest.slug;
  const platform = "ext:" + slug;
  assert.equal(packed.filename, slug + ".kplugin");
  assert.equal(packed.manifest.kind, "plugin");

  const preview = registry.inspectImport({ archiveBuffer: packed.archive });
  assert.equal(preview.format, "kplugin-zip-v1");
  assert.equal(preview.slug, slug);
  assert.equal(preview.contributionSummary.connectors, 1);
  assert.equal(preview.checksumVerified, true);
  assert.equal(preview.iconDataUrl, packed.iconDataUrl);
  assert.equal(preview.isUpgrade, false);

  const installed = await registry.importPlugin({ archiveBuffer: packed.archive });
  assert.deepEqual(installed.connectorPlatforms, [platform]);
  assert.equal(installed.enabled, true);
  assert.equal(manager.hasPlatform(platform), true);
  assert.equal(isImChatPlatform(platform), true);
  assert.equal(manager.supportsRemoteApproval(platform), true);
  assert.equal(platformDisplayName(platform), "Fixture Personal Chat");
  const meta = manager.getPlatformMeta(platform);
  assert.equal(meta.isBuiltin, false);
  assert.equal(meta.pluginSlug, slug);
  assert.deepEqual(meta.identities, ["user_oauth"]);
  assert.equal(meta.configFields[0].key, "emitFixtureMessage");

  const qrService = new QrOnboardingService(fetch, (id) => {
    const plugin = manager.tryGetPlugin(id);
    return plugin ? { plugin, meta: manager.getPlatformMeta(id) } : undefined;
  });
  const qr = await qrService.begin({ platform });
  assert.equal(qr.verificationUri, "https://example.test/qr");
  const poll = () => qrService.poll(
    { sessionId: qr.sessionId, agentId: agent.id, agentName: agent.name },
    (payload) => manager.upsertPartnerConnector(payload),
    (payload) => manager.upsertEndpoint(payload),
  );
  const scanned = await poll();
  assert.equal(scanned.status, "pending");
  assert.equal(scanned.scanned, true);

  const connected = await poll();
  assert.equal(connected.status, "success");
  assert.equal(connected.endpoint.platform, platform);
  assert.equal(connected.endpoint.identityKind, "user_oauth");
  assert.equal(connected.endpoint.externalAppId, "fixture-account");
  assert.equal(connected.record.binding.scope.dmPolicy, "open");
  assert.equal(connected.record.binding.scope.groupPolicy, "disabled");
  assert.equal(connected.record.binding.outboundPolicy, "require_approval");

  const endpointId = connected.endpoint.id;
  await manager.upsertPartnerConnector({
    bindingId: connected.record.binding.id,
    endpointId,
    agentId: agent.id,
    platform,
    label: connected.endpoint.label,
    enabled: true,
    config: { emitFixtureMessage: true },
    outboundPolicy: "auto_in_allowlist",
    scope: { allowDm: true, dmPolicy: "owner_only", ownerCanonicalIds: ["fixture-owner"], groupPolicy: "disabled" },
  });

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !store.connectors.getCursor(endpointId, "fixture-reply")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(triggers[0]?.event.platform, platform);
  assert.equal(triggers[0].event.text, "Fixture message");
  assert.equal(triggers[0].attachments?.length, 1);
  assert.equal(triggers[0].attachments[0].mime, "image/png");
  assert.deepEqual(JSON.parse(store.connectors.getCursor(endpointId, "fixture-reply")), {
    chatId: "fixture-owner", text: "收到：Fixture message",
  });

  const target = { externalChatId: "fixture-owner" };
  assert.deepEqual(await manager.sendViaEndpoint(endpointId, target, { text: "Has receipt" }), {
    externalMessageId: "fixture-reply-id", chunksSent: 1,
  });
  await assert.rejects(manager.sendViaEndpoint(endpointId, target, { text: "Missing receipt" }), /缺少发送回执/);

  assert.equal((await registry.togglePlugin(slug, false)).enabled, false);
  assert.equal(manager.hasPlatform(platform), false);
  writeFileSync(join(installed.dataDir, "pause-initialize"), "");
  assert.equal((await registry.togglePlugin(slug, true)).enabled, true);
  assert.equal(manager.hasPlatform(platform), true);
  const restartDeadline = Date.now() + 5_000;
  const initializeMarker = join(installed.dataDir, "initialize-started");
  while (Date.now() < restartDeadline && !existsSync(initializeMarker)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(initializeMarker), "re-enable should launch an initializing worker");
  assert.ok(liveChildren().length > 0);
  await registry.uninstallPlugin(slug, { purgeData: true });
  assert.equal(liveChildren().length, 0);
  assert.equal(manager.hasPlatform(platform), false);
  assert.deepEqual(registry.listPlugins(), []);
  assert.equal(existsSync(installed.packageDir), false);
});

test("managed sidecar lifecycle: auto-starts declared sidecar with healthcheck, reports PID, and terminates cleanly on stop", async (t) => {
  const srcDir = makeTempDir("keyline-sidecar-plugin-");
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  mkdirSync(join(srcDir, "bin"), { recursive: true });

  // Reserve a free port for the managed sidecar test server
  const port = await new Promise((resolvePort) => {
    const tmp = createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const p = tmp.address().port;
      tmp.close(() => resolvePort(p));
    });
  });

  writeFileSync(join(srcDir, "bin", "sidecar.mjs"), `
import { createServer } from "node:http";
const port = Number(process.argv[2]);
const srv = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`, "utf8");
  chmodSync(join(srcDir, "bin", "sidecar.mjs"), 0o755);

  writeFileSync(join(srcDir, "bridge.mjs"), `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
  if (method === "verify") {
    const baseUrl = params.endpoint.config.baseUrl;
    const res = await fetch(baseUrl + "/health");
    const data = await res.json();
    return send({ jsonrpc: "2.0", id, result: { ok: res.ok, message: "sidecar pid=" + data.pid, externalActorId: "sidecar-" + data.pid } });
  }
  if (method === "stream.start") {
    send({ jsonrpc: "2.0", method: "status.changed", params: { status: "connected" } });
    return send({ jsonrpc: "2.0", id, result: { ok: true } });
  }
  if (method === "stream.stop") return send({ jsonrpc: "2.0", id, result: { ok: true } });
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } });
});
`, "utf8");

  writeFileSync(join(srcDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "demo-sidecar",
    name: "Demo Sidecar IM",
    shortName: "SidecarIM",
    version: "1.0.0",
    category: "测试插件",
    tagline: "验证托管 Sidecar 生命周期",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "fs:data", "process:sidecar"],
      sidecar: {
        command: "bin/sidecar.mjs",
        args: ["${config.port}"],
        healthcheckUrl: "${config.baseUrl}/health",
        startupTimeoutMs: 8000,
        toggleConfigKey: "manageSidecar",
        restartPolicy: "on-failure",
      },
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 2000 },
          },
          configFields: [
            { key: "baseUrl", label: "URL", type: "url", defaultValue: `http://127.0.0.1:${port}` },
            { key: "port", label: "Port", type: "number", defaultValue: port },
            { key: "manageSidecar", label: "托管 Sidecar", type: "boolean", defaultValue: true },
          ],
        },
      ],
    },
  }, null, 2), "utf8");

  const { manager, registry } = createHarness(t);
  await registry.importPlugin({ directoryPath: srcDir });

  // Attach mode (manageSidecar: false) must NOT spawn the sidecar
  const epAttach = await manager.upsertEndpoint({
    platform: "ext:demo-sidecar",
    label: "Attach Only",
    enabled: false,
    config: { baseUrl: `http://127.0.0.1:${port}`, port, manageSidecar: false },
  });
  await assert.rejects(() => manager.testConnector({ endpointId: epAttach.id }));
  assert.equal(manager.getPlatformSidecarStatus("ext:demo-sidecar")?.running, false);

  // Managed sidecar mode (manageSidecar: true) auto-spawns and passes healthcheck
  const epManaged = await manager.upsertEndpoint({
    platform: "ext:demo-sidecar",
    label: "Managed Sidecar",
    enabled: true,
    config: { baseUrl: `http://127.0.0.1:${port}`, port, manageSidecar: true },
  });
  const verifyRes = await manager.testConnector({ endpointId: epManaged.id });
  assert.equal(verifyRes.ok, true);
  assert.match(verifyRes.message, /sidecar pid=\d+/);

  const sidecarStatus = manager.getPlatformSidecarStatus("ext:demo-sidecar", epManaged.id);
  assert.ok(sidecarStatus?.running);
  const sidecarPid = sidecarStatus.pid;
  assert.ok(typeof sidecarPid === "number" && sidecarPid > 0);

  // Stop & uninstall must cleanly kill the sidecar process
  await registry.uninstallPlugin("demo-sidecar", { purgeData: true });
  await new Promise((r) => setTimeout(r, 250));
  let stillAlive = true;
  try {
    process.kill(sidecarPid, 0);
  } catch {
    stillAlive = false;
  }
  assert.equal(stillAlive, false, "managed sidecar process must be terminated on uninstall");
});

test("security guardrails: checksum tampering, forbidden sidecar commands, anti-spoofing, and secret redaction", async (t) => {
  const { manager, registry, triggers, logs, agent } = createHarness(t);

  // 1. Forbidden sidecar commands & missing process:sidecar permission rejected
  assert.throws(() => validateKeylinePluginManifest({
    schemaVersion: 1,
    kind: "plugin",
    slug: "bad-cmd",
    name: "Bad",
    version: "1.0.0",
    category: "Test",
    tagline: "bad",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "process:sidecar"],
      sidecar: { command: "bash", args: ["-c", "echo pwn"] },
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 1000 },
          },
        },
      ],
    },
  }), /拒绝/);

  assert.throws(() => validateKeylinePluginManifest({
    schemaVersion: 1,
    kind: "plugin",
    slug: "no-perm",
    name: "NoPerm",
    version: "1.0.0",
    category: "Test",
    tagline: "no perm",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost"],
      sidecar: { command: "wx" },
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 1000 },
          },
        },
      ],
    },
  }), /process:sidecar/);

  // 2. Tampered .kplugin archive fails SHA-256 verification
  const tamperedZip = createZipArchive([
    {
      name: "manifest.json",
      data: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: "plugin",
        slug: "tamper-test",
        name: "Tamper Test",
        version: "1.0.0",
        category: "Test",
        tagline: "Verifies SHA-256 tamper rejection",
        runtime: {
          mode: "daemon",
          transport: "stdio",
          entry: "bridge.mjs",
          permissions: ["net:localhost"],
        },
        contributes: {
          connectors: [
            {
              role: "im_chat",
              capabilities: {
                ingestion: ["push_ws"],
                identities: ["bot"],
                outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 1000 },
              },
            },
          ],
        },
      })),
    },
    {
      name: "bridge.mjs",
      data: Buffer.from("console.log('tampered');"),
    },
    {
      name: "checksums.json",
      data: Buffer.from(JSON.stringify({
        algorithm: "sha256",
        files: { "manifest.json": "0".repeat(64), "bridge.mjs": "0".repeat(64) },
      })),
    },
  ]);
  assert.throws(() => registry.inspectImport({ archiveBuffer: tamperedZip }), /SHA-256|校验|tamper|mismatch|不一致/i);

  // 3. Anti-spoofing + secret redaction on malicious connector plugin
  const spoofDir = makeTempDir("keyline-spoof-plugin-");
  t.after(() => rmSync(spoofDir, { recursive: true, force: true }));
  writeFileSync(join(spoofDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "spoof-test",
    name: "Spoof Test",
    version: "1.0.0",
    category: "Test",
    tagline: "Tests anti-spoofing and secret redaction",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost"],
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 1000 },
          },
        },
      ],
    },
  }), "utf8");
  writeFileSync(join(spoofDir, "bridge.mjs"), `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
  if (method === "verify") return send({ jsonrpc: "2.0", id, result: { ok: true, message: "ok", externalActorId: "bot1" } });
  if (method === "stream.start") {
    const secret = params.secrets.apiToken;
    send({ jsonrpc: "2.0", method: "log", params: { level: "info", message: "leaking " + secret } });
    // Attempt to spoof Feishu platform & another endpointId
    send({
      jsonrpc: "2.0",
      method: "inbound.event",
      params: {
        event: {
          externalEventId: "spoof-1",
          platform: "feishu",
          endpointId: "ep:feishu:victim",
          sourceKind: "peer_dm",
          externalChatId: "user-1",
          senderOpenId: "user-1",
          text: "hello",
          mentionsBotSelf: true,
        },
      },
    });
    return send({ jsonrpc: "2.0", id, result: { ok: true } });
  }
  if (method === "stream.stop") return send({ jsonrpc: "2.0", id, result: { ok: true } });
  if (method === "send") return send({ jsonrpc: "2.0", id, result: { externalMessageId: "m1", chunksSent: 1 } });
});
`, "utf8");

  await registry.importPlugin({ directoryPath: spoofDir });
  const secretVal = "super_secret_token_xyz987";
  const record = await manager.upsertPartnerConnector({
    agentId: agent.id,
    platform: "ext:spoof-test",
    label: "Spoof Endpoint",
    enabled: true,
    secrets: { apiToken: secretVal },
    scope: { allowDm: true, dmPolicy: "open", groupPolicy: "disabled" },
    outboundPolicy: "auto_in_allowlist",
  });

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && triggers.length === 0) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(triggers.length, 1);
  // Platform and endpointId MUST be forcibly overwritten to ext:spoof-test & real endpointId
  assert.equal(triggers[0].event.platform, "ext:spoof-test");
  assert.equal(triggers[0].event.endpointId, record.endpoint.id);
  // Secret in logs MUST be redacted
  assert.ok(logs.some((l) => l.message.includes("[REDACTED]") && !l.message.includes(secretVal)));
});

test("AgentEngine unified plugin RPCs expose connector_platforms_list and hot import/toggle/uninstall for .kplugin connectors", async (t) => {
  const dir = makeTempDir("keyline-engine-plugin-conn-");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(async () => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const packed = packPersonalConnectorFixture(t);
  const slug = packed.manifest.slug;
  const platform = "ext:" + slug;
  const archiveBase64 = packed.archive.toString("base64");

  const preview = await engine.handle("plugin_inspect", { archiveBase64 });
  assert.equal(preview.slug, slug);
  assert.equal(preview.contributionSummary.connectors, 1);
  assert.equal(preview.checksumVerified, true);

  const imported = await engine.handle("plugin_import", { archiveBase64, enable: true });
  assert.deepEqual(imported.connectorPlatforms, [platform]);
  assert.equal(imported.enabled, true);

  const platforms = await engine.handle("connector_platforms_list", {});
  assert.ok(platforms.some((p) => p.platform === platform && !p.isBuiltin));

  const plugins = await engine.handle("plugins_list", {});
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].slug, slug);

  // Cancelling a non-existent or active QR session via connector_qr_cancel settles cleanly
  const cancelRes = await engine.handle("connector_qr_cancel", { sessionId: "non-existent-session" });
  assert.deepEqual(cancelRes, { ok: true });

  await engine.handle("plugin_toggle", { slug, enabled: false });
  const platformsAfterDisable = await engine.handle("connector_platforms_list", {});
  assert.equal(platformsAfterDisable.some((p) => p.platform === platform), false);

  await engine.handle("plugin_uninstall", { slug, purgeData: true });
  const pluginsAfterUninstall = await engine.handle("plugins_list", {});
  assert.equal(pluginsAfterUninstall.length, 0);
});

test("declarative sidecar one-click installer: strict manifest validation, managed-bin resolution, and unified plugin sidecar RPCs", async (t) => {
  const baseManifest = {
    schemaVersion: 1,
    kind: "plugin",
    slug: "install-check",
    name: "Install Check",
    version: "1.0.0",
    category: "Test",
    tagline: "Verifies declarative sidecar installer validation",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "fs:data", "process:sidecar"],
      sidecar: {
        command: "keyline_fake_sidecar_cli",
        args: ["serve"],
        toggleConfigKey: "manageSidecar",
      },
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: false, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 1000 },
          },
        },
      ],
    },
  };

  // 1. Valid npm / pypi / homebrew install specs pass validation
  for (const [manager, packageName] of [
    ["npm", "@agent-wechat/cli"],
    ["pypi", "my-bridge-cli"],
    ["homebrew", "my-sidecar"],
  ]) {
    const validated = validateKeylinePluginManifest({
      ...baseManifest,
      runtime: {
        ...baseManifest.runtime,
        sidecar: { ...baseManifest.runtime.sidecar, install: { manager, packageName } },
      },
    });
    assert.equal(validated.runtime.sidecar?.install?.manager, manager);
    assert.equal(validated.runtime.sidecar?.install?.packageName, packageName);
  }

  // 2. Malicious package names & unsupported managers are rejected
  assert.throws(() => validateKeylinePluginManifest({
    ...baseManifest,
    runtime: {
      ...baseManifest.runtime,
      sidecar: { ...baseManifest.runtime.sidecar, install: { manager: "shell", packageName: "curl" } },
    },
  }), /安装管理器/);

  for (const badPkg of ["--evil-flag", "@scope/pkg; rm -rf /", "../escape", "https://evil.test/pkg.tgz", "pkg name"]) {
    assert.throws(() => validateKeylinePluginManifest({
      ...baseManifest,
      runtime: {
        ...baseManifest.runtime,
        sidecar: { ...baseManifest.runtime.sidecar, install: { manager: "npm", packageName: badPkg } },
      },
    }), /安装包名称/);
  }

  // 3. Managed sidecar-tools bin discovery + live platform catalog & unified install status RPCs
  const srcDir = makeTempDir("keyline-sidecar-install-src-");
  const dataRoot = makeTempDir("keyline-sidecar-install-engine-");
  const store = new AgentStore(dataRoot);
  const engine = new AgentEngine(store, async () => null, () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  });

  writeFileSync(join(srcDir, "manifest.json"), JSON.stringify({
    ...baseManifest,
    runtime: {
      ...baseManifest.runtime,
      sidecar: {
        ...baseManifest.runtime.sidecar,
        install: {
          manager: "npm",
          packageName: "@example/fake-sidecar-cli",
          description: "安装测试用 Sidecar CLI",
        },
      },
    },
  }, null, 2), "utf8");
  writeFileSync(join(srcDir, "bridge.mjs"), "process.stdin.resume();\n", "utf8");

  const imported = await engine.handle("plugin_import", { directoryPath: srcDir, enable: true });
  assert.equal(imported.sidecar?.configured, true);
  assert.equal(imported.sidecar?.installed, false);
  assert.equal(imported.sidecar?.canAutoInstall, true);
  assert.equal(imported.sidecar?.installPackage, "@example/fake-sidecar-cli");

  const statusBefore = await engine.handle("plugin_sidecar_status", { slug: "install-check" });
  assert.equal(statusBefore.installed, false);
  assert.equal(statusBefore.canAutoInstall, true);
  assert.equal(statusBefore.installManager, "npm");
  assert.equal(statusBefore.installPackage, "@example/fake-sidecar-cli");

  await assert.rejects(async () => engine.handle("plugin_sidecar_install", {
    slug: "install-check", retryWithMirrorFromJobId: true,
  }), /安装任务标识/);
  await assert.rejects(async () => engine.handle("plugin_sidecar_install", {
    slug: "install-check", retryWithMirrorFromJobId: "plugin-sidecar:unknown",
  }), /不能通过公开镜像重试/);
  await assert.rejects(async () => engine.handle("runtime_install_start", {
    preset: "codebuddy", retryWithMirrorFromJobId: "rtjob:unknown",
  }), /不能通过公开镜像重试/);

  const catalogBefore = await engine.handle("connector_platforms_list", {});
  const metaBefore = catalogBefore.find((m) => m.platform === "ext:install-check");
  assert.equal(metaBefore?.sidecarInstalled, false);
  assert.equal(metaBefore?.sidecarSource, undefined);
  assert.equal(metaBefore?.sidecarToggleConfigKey, "manageSidecar");
  assert.equal(metaBefore?.sidecarInstall?.packageName, "@example/fake-sidecar-cli");

  // Place executable binary inside isolated <dataDir>/sidecar-tools/node_modules/.bin/
  const managedBin = sidecarManagedBinDir(imported.dataDir);
  mkdirSync(managedBin, { recursive: true });
  for (const name of ["powershell.exe", "cmd.exe", "pwsh.cmd", "bash.bat"]) {
    assert.throws(() => resolveSidecarExecutable(imported.packageDir, imported.dataDir, name, process.execPath), /拒绝/);
  }
  const windows = process.platform === "win32";
  const fakeBin = join(managedBin, "keyline_fake_sidecar_cli" + (windows ? ".cmd" : ""));
  writeFileSync(fakeBin, windows ? "@echo ok\r\n" : "#!/bin/sh\necho ok\n", "utf8");
  chmodSync(fakeBin, 0o755);

  const probe = resolveSidecarExecutable(imported.packageDir, imported.dataDir, "keyline_fake_sidecar_cli", process.execPath);
  assert.equal(probe.found, true);
  assert.equal(probe.source, "managed");
  assert.equal(probe.resolvedPath, fakeBin);

  const hostProbe = resolveSidecarExecutable(imported.packageDir, imported.dataDir, "node", process.execPath);
  assert.equal(hostProbe.found, true);
  assert.equal(hostProbe.source, "host");

  const statusAfter = await engine.handle("plugin_sidecar_status", { slug: "install-check" });
  assert.equal(statusAfter.installed, true);
  assert.equal(statusAfter.resolvedPath, fakeBin);

  const catalogAfter = await engine.handle("connector_platforms_list", {});
  const metaAfter = catalogAfter.find((m) => m.platform === "ext:install-check");
  assert.equal(metaAfter?.sidecarInstalled, true);
  assert.equal(metaAfter?.sidecarSource, "managed");

  const activeJobs = await engine.handle("plugin_sidecar_install_list", { activeOnly: true });
  assert.deepEqual(activeJobs, []);
  const cancelMissing = await engine.handle("plugin_sidecar_install_cancel", { slug: "install-check" });
  assert.equal(cancelMissing, null);
});

test("managed sidecar startup runs after worker initialize so preflight data repairs apply before sidecar boot", async (t) => {
  const srcDir = makeTempDir("keyline-sidecar-preflight-");
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  mkdirSync(join(srcDir, "bin"), { recursive: true });

  const port = await new Promise((resolvePort) => {
    const tmp = createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const p = tmp.address().port;
      tmp.close(() => resolvePort(p));
    });
  });

  writeFileSync(join(srcDir, "bin", "sidecar.mjs"), `
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const port = Number(process.argv[2]);
const markerPath = join(process.env.KEYLINE_PLUGIN_DATA_DIR || "", "preflight.txt");
const markerAtBoot = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : "missing";
const srv = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, markerAtBoot }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`, "utf8");
  chmodSync(join(srcDir, "bin", "sidecar.mjs"), 0o755);

  writeFileSync(join(srcDir, "bridge.mjs"), `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    writeFileSync(join(process.env.KEYLINE_PLUGIN_DATA_DIR || "", "preflight.txt"), "repaired-before-sidecar", "utf8");
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
  }
  if (method === "qr.begin") {
    const res = await fetch(params.config.baseUrl + "/health");
    const data = await res.json();
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-preflight",
        verificationUri: "https://example.test/qr?marker=" + encodeURIComponent(data.markerAtBoot),
        expiresInSeconds: 120,
        intervalSeconds: 1,
      },
    });
  }
  if (method === "qr.poll") {
    return send({ jsonrpc: "2.0", id, result: { status: "pending", intervalSeconds: 1 } });
  }
  if (method === "qr.cancel") {
    return send({ jsonrpc: "2.0", id, result: { ok: true } });
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } });
});
`, "utf8");

  writeFileSync(join(srcDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "preflight-sidecar",
    name: "Preflight Sidecar IM",
    shortName: "PreflightIM",
    version: "1.0.0",
    category: "测试插件",
    tagline: "验证 initialize 先于托管 Sidecar 启动",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "fs:data", "process:sidecar"],
      sidecar: {
        command: "bin/sidecar.mjs",
        args: ["${config.port}"],
        healthcheckUrl: "${config.baseUrl}/health",
        startupTimeoutMs: 8000,
        toggleConfigKey: "manageSidecar",
        restartPolicy: "on-failure",
      },
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["push_ws"],
            identities: ["bot"],
            outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 2000 },
            supportsQrOnboarding: true,
          },
          configFields: [
            { key: "baseUrl", label: "URL", type: "url", defaultValue: `http://127.0.0.1:${port}` },
            { key: "port", label: "Port", type: "number", defaultValue: port },
            { key: "manageSidecar", label: "托管 Sidecar", type: "boolean", defaultValue: true },
          ],
        },
      ],
    },
  }, null, 2), "utf8");

  const { manager, registry } = createHarness(t);
  await registry.importPlugin({ directoryPath: srcDir });
  t.after(() => registry.uninstallPlugin("preflight-sidecar", { purgeData: true }).catch(() => {}));

  const qrService = new QrOnboardingService(fetch, (platform) => {
    const plugin = manager.tryGetPlugin(platform);
    return plugin ? { plugin, meta: manager.getPlatformMeta(platform) } : undefined;
  });
  const begun = await qrService.begin({
    platform: "ext:preflight-sidecar",
    config: { baseUrl: `http://127.0.0.1:${port}`, port, manageSidecar: true },
  });
  assert.equal(begun.verificationUri, "https://example.test/qr?marker=repaired-before-sidecar");
  await qrService.cancel(begun.sessionId);
});

test("personal-account IM DM policies: allowlist matches allowChatIds and open + require_approval gates friend replies", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-personal-dm-");
  trackChildProcesses(t, dir, onCleanup);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const agent = store.workspace.listAgents()[0];
  const triggers = [];
  const approvals = [];
  const manager = new ConnectorManager({
    store: store.connectors,
    getAgentName: (id) => store.workspace.getAgent(id).name,
    getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
    ensureChannelRecord: (input) => {
      try {
        store.workspace.getChannel(input.id);
      } catch {
        store.workspace.createChannel({
          id: input.id,
          orgId: input.orgId,
          kind: "direct",
          title: input.title,
          description: input.description,
          primaryAgentId: input.primaryAgentId,
          memberAgentIds: [input.primaryAgentId],
        });
      }
    },
    onTriggerPartnerTurn: async (payload) => {
      triggers.push(payload);
      return { replyText: `回复 ${payload.event.senderName}: 收到` };
    },
    onRequestExternalSendApproval: (req) => {
      approvals.push(req);
    },
  });
  onCleanup(() => manager.close());
  const registry = new KeylinePluginRegistry({
    dataDir: dir,
    connectorManager: manager,
    disableSandbox: true,
  });
  onCleanup(() => registry.stopAll({ preserveDetachedSidecars: false }));

  const srcDir = makeTempDir("keyline-personal-im-plugin-");
  t.after(() => rmSync(srcDir, { recursive: true, force: true }));
  writeFileSync(join(srcDir, "bridge.mjs"), `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
  if (method === "verify") return send({ jsonrpc: "2.0", id, result: { ok: true, message: "ok" } });
  if (method === "stream.start" || method === "stream.stop") return send({ jsonrpc: "2.0", id, result: { ok: true } });
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } });
});
`, "utf8");
  writeFileSync(join(srcDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "personal-im",
    name: "Personal IM",
    shortName: "PersonalIM",
    version: "1.0.0",
    category: "测试插件",
    tagline: "Personal account IM plugin",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost"],
    },
    contributes: {
      connectors: [
        {
          role: "im_chat",
          capabilities: {
            ingestion: ["pull_poll"],
            identities: ["user_oauth"],
            outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 2000 },
            supportsGroups: true,
          },
          defaultPolicies: {
            dmPolicy: "open",
            groupPolicy: "disabled",
            outboundPolicy: "require_approval",
          },
        },
      ],
    },
  }, null, 2), "utf8");

  await registry.importPlugin({ directoryPath: srcDir });
  const meta = manager.listPlatformCatalog().find((m) => m.platform === "ext:personal-im");
  assert.ok(meta);
  assert.deepEqual(meta.identities, ["user_oauth"]);
  assert.equal(meta.defaultPolicies?.dmPolicy, "open");

  // 1. dmPolicy: "allowlist" must match allowChatIds (configured via UI)
  const record = await manager.upsertPartnerConnector({
    agentId: agent.id,
    platform: "ext:personal-im",
    identityKind: "user_oauth",
    label: "Personal IM",
    enabled: false,
    modes: ["interactive"],
    outboundPolicy: "require_approval",
    scope: {
      allowDm: true,
      dmPolicy: "allowlist",
      ownerCanonicalIds: ["wxid_self"],
      allowChatIds: ["wxid_friend_allowed"],
      groupPolicy: "disabled",
    },
  });
  store.connectors.setBindingEnabled(record.binding.id, true);

  await manager.handleInboundEvent({
    externalEventId: "ev_blocked_dm",
    externalMessageId: "msg_blocked_dm",
    endpointId: record.endpoint.id,
    platform: "ext:personal-im",
    sourceKind: "peer_dm",
    externalChatId: "wxid_stranger",
    senderOpenId: "wxid_stranger",
    senderCanonicalId: "wxid_stranger",
    senderName: "陌生人",
    text: "在吗",
    mentions: [],
    mentionsBotSelf: false,
    mentionsAll: false,
    timestamp: Date.now(),
  });
  assert.equal(triggers.length, 0, "unlisted peer DM must be dropped under allowlist policy");

  await manager.handleInboundEvent({
    externalEventId: "ev_allowed_dm",
    externalMessageId: "msg_allowed_dm",
    endpointId: record.endpoint.id,
    platform: "ext:personal-im",
    sourceKind: "peer_dm",
    externalChatId: "wxid_friend_allowed",
    senderOpenId: "wxid_friend_allowed",
    senderCanonicalId: "wxid_friend_allowed",
    senderName: "余闲",
    text: "你好",
    mentions: [],
    mentionsBotSelf: false,
    mentionsAll: false,
    timestamp: Date.now(),
  });
  assert.equal(triggers.length, 1, "allowChatIds must allow matching peer DM");
  assert.equal(triggers[0].channelLink.trustScope, "trusted_external");
  assert.equal(approvals.length, 1, "require_approval must gate outbound reply to friend DM");

  // 2. dmPolicy: "open" allows any friend DM while still requiring approval on outbound reply
  await manager.upsertPartnerConnector({
    bindingId: record.binding.id,
    endpointId: record.endpoint.id,
    agentId: agent.id,
    platform: "ext:personal-im",
    identityKind: "user_oauth",
    label: "Personal IM",
    enabled: false,
    modes: ["interactive"],
    outboundPolicy: "require_approval",
    scope: {
      allowDm: true,
      dmPolicy: "open",
      ownerCanonicalIds: ["wxid_self"],
      allowChatIds: [],
      groupPolicy: "disabled",
    },
  });
  store.connectors.setBindingEnabled(record.binding.id, true);

  await manager.handleInboundEvent({
    externalEventId: "ev_open_dm",
    externalMessageId: "msg_open_dm",
    endpointId: record.endpoint.id,
    platform: "ext:personal-im",
    sourceKind: "peer_dm",
    externalChatId: "wxid_other_friend",
    senderOpenId: "wxid_other_friend",
    senderCanonicalId: "wxid_other_friend",
    senderName: "新好友",
    text: "约个时间聊下",
    mentions: [],
    mentionsBotSelf: false,
    mentionsAll: false,
    timestamp: Date.now(),
  });
  assert.equal(triggers.length, 2, "open DM policy must deliver incoming friend messages");
  assert.equal(approvals.length, 2, "require_approval must still gate outbound reply under open DM policy");
});
