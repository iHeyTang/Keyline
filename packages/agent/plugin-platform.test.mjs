import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluateWhenClause,
  KeylinePluginRegistry,
  LOCAL_EXECUTION_BACKEND_ID,
  validateKeylinePluginManifest,
} from "./plugins/index.ts";

function makeSnapshot(overrides = {}) {
  return {
    usedWorktree: false,
    backendId: LOCAL_EXECUTION_BACKEND_ID,
    env: {},
    metadata: {},
    statusBadges: [],
    activeAsyncCommands: [],
    hasDiffConflicts: false,
    ...overrides,
  };
}

test("evaluateWhenClause evaluates organic visibility expressions safely without eval", () => {
  const emptyCtx = makeSnapshot();
  assert.equal(evaluateWhenClause("project.hasWorkspace || matter.hasWorktree || task.hasAsyncCommand", emptyCtx), false);
  assert.equal(evaluateWhenClause("!backend.isRemote", emptyCtx), true);

  const codeCtx = makeSnapshot({ cwd: "/tmp/repo", usedWorktree: true, backendId: "local" });
  assert.equal(evaluateWhenClause("project.hasWorkspace || matter.hasWorktree", codeCtx), true);
  assert.equal(evaluateWhenClause("matter.hasWorktree && !backend.isRemote", codeCtx), true);
  assert.equal(evaluateWhenClause("backend.id == 'local'", codeCtx), true);
  assert.equal(evaluateWhenClause("task.hasAsyncCommand", codeCtx), false);

  // Invalid / malicious syntax must fail closed
  assert.equal(evaluateWhenClause("process.exit(1)", codeCtx), false);
  assert.equal(evaluateWhenClause("project.hasWorkspace ; true", codeCtx), false);
});

test("validateKeylinePluginManifest validates unified .kplugin connector manifests and rejects legacy kind: connector", () => {
  const sampleManifest = {
    schemaVersion: 1,
    kind: "plugin",
    slug: "test-chat-connector",
    name: "Test Chat Connector",
    version: "1.0.0",
    category: "Connector",
    tagline: "Connector manifest fixture",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "fs:data", "process:sidecar"],
      sidecar: { command: "test-helper", args: ["serve"] },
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
        },
      ],
    },
  };
  const validated = validateKeylinePluginManifest(sampleManifest);
  assert.equal(validated.kind, "plugin");
  assert.equal(validated.slug, "test-chat-connector");
  assert.equal(validated.runtime.mode, "daemon");
  assert.equal(validated.contributes.connectors?.length, 1);
  assert.equal(validated.runtime.sidecar?.command, "test-helper");

  // Legacy kind: "connector" must be rejected with zero compatibility fallback
  assert.throws(() => validateKeylinePluginManifest({
    ...sampleManifest,
    kind: "connector",
  }), /kind: "plugin"/);
});

test("managed sidecars start on enable and stop before the plugin is disabled", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-managed-sidecar-"));
  const packageDir = join(root, "package");
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  const slug = "managed-test-sidecar";
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, kind: "plugin", slug, name: "Managed Sidecar", version: "1.0.0",
    category: "Test", tagline: "Lifecycle fixture",
    runtime: {
      mode: "daemon", transport: "stdio", entry: "plugin.mjs",
      permissions: ["process:sidecar"], startOnEnable: true,
      sidecar: { command: "bin/helper" },
    },
    contributes: {},
  }));
  writeFileSync(join(packageDir, "bin", "helper"), "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
  writeFileSync(join(packageDir, "plugin.mjs"), `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
  if (message.method === "plugin.shutdown") break;
}
`);
  const dataDir = join(root, "agent");
  const registry = new KeylinePluginRegistry({ dataDir });
  let restarted;
  t.after(async () => {
    await restarted?.stopAll();
    await registry.stopAll();
    rmSync(root, { recursive: true, force: true });
  });
  const untilRunning = async (service) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await service.getSidecarStatus(slug);
      assert.equal(status.lastError, undefined);
      if (status.running && status.pid) return status.pid;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.fail("Managed native sidecar did not start");
  };

  await registry.importPlugin({ directoryPath: packageDir, enable: true });
  const first = await untilRunning(registry);
  await registry.togglePlugin(slug, false);
  assert.throws(() => process.kill(first, 0), { code: "ESRCH" });
  await registry.togglePlugin(slug, true);
  const second = await untilRunning(registry);
  assert.notEqual(second, first);
  await registry.stopAll();

  restarted = new KeylinePluginRegistry({ dataDir });
  restarted.loadInstalledPlugins();
  await untilRunning(restarted);
});

test("readPluginReadme reads bundled README.md safely and returns null when absent", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "keyline-plugin-readme-"));
  const dataDir = join(tmp, "data");
  const pkgWithReadme = join(tmp, "pkg-with-readme");
  const pkgNoReadme = join(tmp, "pkg-no-readme");
  mkdirSync(pkgWithReadme, { recursive: true });
  mkdirSync(pkgNoReadme, { recursive: true });

  const makeManifest = (slug) => ({
    schemaVersion: 1,
    kind: "plugin",
    slug,
    name: `Plugin ${slug}`,
    version: "1.0.0",
    category: "研发增强",
    tagline: "Test plugin",
    riskLevel: "standard",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "plugin.mjs",
      permissions: ["fs:data"],
    },
    contributes: {},
  });

  writeFileSync(join(pkgWithReadme, "manifest.json"), JSON.stringify(makeManifest("readme-demo")));
  writeFileSync(join(pkgWithReadme, "plugin.mjs"), "process.stdin.resume();\n");
  writeFileSync(join(pkgWithReadme, "README.md"), "# Readme Demo\n\nHello **Keyline**!\n");

  writeFileSync(join(pkgNoReadme, "manifest.json"), JSON.stringify(makeManifest("bare-demo")));
  writeFileSync(join(pkgNoReadme, "plugin.mjs"), "process.stdin.resume();\n");

  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  try {
    await registry.importPlugin({ directoryPath: pkgWithReadme, enable: false });
    await registry.importPlugin({ directoryPath: pkgNoReadme, enable: false });

    const withDoc = registry.readPluginReadme("readme-demo");
    assert.equal(withDoc.slug, "readme-demo");
    assert.equal(withDoc.filename, "README.md");
    assert.match(withDoc.markdown ?? "", /Hello \*\*Keyline\*\*/);

    const noDoc = registry.readPluginReadme("bare-demo");
    assert.equal(noDoc.slug, "bare-demo");
    assert.equal(noDoc.markdown, null);
  } finally {
    await registry.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
