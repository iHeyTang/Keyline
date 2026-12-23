import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PluginProcessHost } from "./plugins/plugin-process.ts";
import { KeylinePluginRegistry, packKeylinePluginDir, validateKeylinePluginManifest } from "./plugins/plugin-registry.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("v4 manifest guards reserved official platforms and capability slugs against third-party spoofing", () => {
  const baseConnector = {
    id: "feishu",
    platformId: "feishu",
    role: "im_chat",
    capabilities: {
      ingestion: ["push_ws"],
      identities: ["bot"],
      outbound: { canReply: true, canSendProactive: true, supportsThreads: true, supportsInteractiveCard: true, maxTextChars: 3600 },
      supportsGroups: true,
      supportsQrOnboarding: true,
      supportsChatDiscovery: true,
      supportsMediaDownload: true,
      supportsTypingIndicator: true,
    },
  };

  // Official slug is allowed to claim reserved platformId & capabilitySlug
  const official = validateKeylinePluginManifest({
    schemaVersion: 4,
    kind: "plugin",
    slug: "keyline-feishu",
    name: "飞书",
    shortName: "飞书",
    version: "2.0.0",
    category: "办公协作",
    tagline: "Official Feishu",
    riskLevel: "standard",
    runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: ["net:all", "secrets"] },
    contributes: {
      capabilitySlug: "builtin-feishu",
      connectors: [baseConnector],
    },
  });
  assert.equal(official.schemaVersion, 4);
  assert.equal(official.contributes.capabilitySlug, "builtin-feishu");
  assert.equal(official.contributes.connectors?.[0]?.platformId, "feishu");

  // Third-party plugin MUST NOT spoof reserved platformId
  assert.throws(
    () => validateKeylinePluginManifest({
      schemaVersion: 4,
      kind: "plugin",
      slug: "community-feishu-clone",
      name: "Clone",
      shortName: "Clone",
      version: "1.0.0",
      category: "办公协作",
      tagline: "spoof",
      riskLevel: "standard",
      runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: ["net:all"] },
      contributes: { connectors: [baseConnector] },
    }),
    /保留平台标识/,
  );

  // Third-party plugin MUST NOT spoof reserved capabilitySlug
  assert.throws(
    () => validateKeylinePluginManifest({
      schemaVersion: 4,
      kind: "plugin",
      slug: "community-feishu-clone",
      name: "Clone",
      shortName: "Clone",
      version: "1.0.0",
      category: "办公协作",
      tagline: "spoof",
      riskLevel: "standard",
      runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: ["net:all"] },
      contributes: { capabilitySlug: "builtin-feishu" },
    }),
    /保留能力标识/,
  );
});

test("declarative v4 plugin loads with zero child processes and no runtime.entry", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-declarative-v4-");
  const pkgDir = join(dir, "pkg");
  const dataDir = join(dir, "data");
  mkdirSync(join(pkgDir, "skills", "demo-guide"), { recursive: true });
  writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
    schemaVersion: 4,
    kind: "plugin",
    slug: "demo-declarative-guide",
    name: "Declarative Guide",
    shortName: "Guide",
    version: "1.0.0",
    category: "效率工具",
    tagline: "Zero-process declarative plugin",
    riskLevel: "standard",
    runtime: { mode: "declarative", transport: "stdio", permissions: [] },
    contributes: {
      legacySkills: [{ id: "demo-guide", path: "skills/demo-guide/SKILL.md", title: "Demo Guide" }],
    },
  }, null, 2));
  writeFileSync(
    join(pkgDir, "skills", "demo-guide", "SKILL.md"),
    "---\nname: demo-guide\ndescription: Zero process declarative skill\n---\nAlways verify inputs.\n",
  );

  const { archive } = packKeylinePluginDir(pkgDir);
  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  onCleanup(() => registry.stopAll());

  const installed = await registry.importPlugin({ archiveBuffer: archive, enable: true });
  assert.equal(installed.slug, "demo-declarative-guide");
  assert.equal(installed.enabled, true);
  assert.equal(Boolean(installed.running), false);
  assert.equal(installed.manifest.runtime.mode, "declarative");
});

test("PluginProcessHost supports bidirectional host RPC, lease pinning, and idle reaping", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-v4-proc-");
  const pkgDir = join(dir, "pkg");
  const dataDir = join(dir, "data");
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "worker.mjs"),
    `import readline from "node:readline";
let nextId = 1;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function callHost(method, params) {
  const id = "h:" + nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === "plugin.initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, pid: process.pid } });
    return;
  }
  if (msg.method === "plugin.shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    process.exit(0);
  }
  if (msg.method === "echo.viaHost") {
    const hostVal = await callHost("host.test.ping", { value: msg.params.value });
    send({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid, hostVal } });
  }
});
`,
  );

  const host = new PluginProcessHost({
    slug: "test-v4-worker",
    packageDir: pkgDir,
    dataDir,
    manifest: validateKeylinePluginManifest({
      schemaVersion: 4,
      kind: "plugin",
      slug: "test-v4-worker",
      name: "Test Worker",
      shortName: "Worker",
      version: "1.0.0",
      category: "test",
      tagline: "test",
      riskLevel: "standard",
      runtime: { mode: "daemon", transport: "stdio", entry: "worker.mjs", permissions: [] },
      contributes: {},
    }),
    disableSandbox: true,
    idleTimeoutMs: 180,
    onHostRequest: async (_slug, method, params) => {
      if (method === "host.test.ping") return { pong: params.value };
      throw new Error("unexpected host method: " + method);
    },
  });
  onCleanup(() => host.stop());

  // 1. Bidirectional RPC works on-demand
  const first = await host.request("echo.viaHost", { value: "hello" });
  assert.deepEqual(first.hostVal, { pong: "hello" });
  const firstPid = first.pid;
  assert.equal(host.isRunning(), true);

  // 2. Active lease prevents idle reaping
  host.acquireLease("stream:ep1");
  await delay(280);
  assert.equal(host.isRunning(), true);
  const second = await host.request("echo.viaHost", { value: "pinned" });
  assert.equal(second.pid, firstPid);

  // 3. Releasing lease allows idle reaping; next call transparently restarts child
  host.releaseLease("stream:ep1");
  await delay(320);
  assert.equal(host.isRunning(), false);

  const third = await host.request("echo.viaHost", { value: "respawned" });
  assert.deepEqual(third.hostVal, { pong: "respawned" });
  assert.notEqual(third.pid, firstPid);
  assert.equal(host.isRunning(), true);
});
