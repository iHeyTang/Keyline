import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { exportMicroToolPackage, importMicroToolPackage } from "./micro-tool-runner.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/index.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";
import { exportKpackArchive, inspectKpackArchive, installKpackArchive } from "./template-pack.ts";
import { runKeylineCli } from "../../scripts/keyline-cli.mjs";

function writeSamplePluginDir(parentDir, slug, version, opts = {}) {
  const pluginDir = join(parentDir, `${slug}-${version}`);
  mkdirSync(pluginDir, { recursive: true });
  const elevated = opts.elevated !== false;
  writeFileSync(
    join(pluginDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: "plugin",
        slug,
        name: opts.name ?? "Demo Managed Plugin",
        version,
        category: "Engineering",
        tagline: "Sample plugin for CLI & MCP lifecycle tests",
        riskLevel: elevated ? "elevated" : "standard",
        ...(elevated ? { riskNotice: "Requests project workspace hooks." } : {}),
        runtime: {
          mode: "daemon",
          transport: "stdio",
          entry: "plugin.mjs",
          permissions: elevated ? ["fs:data", "workspace:hooks"] : ["fs:data"],
        },
        contributes: {
          statusBadges: [
            { id: "demo-badge", slot: "matter.header", label: `v${version}` },
          ],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(pluginDir, "plugin.mjs"),
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const req = JSON.parse(line);
    if (req.method === "plugin.init") {
      process.stdout.write(JSON.stringify({ id: req.id, result: { ok: true, version: ${JSON.stringify(version)} } }) + "\\n");
    } else if (req.method === "plugin.health") {
      process.stdout.write(JSON.stringify({ id: req.id, result: { ok: true } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + "\\n");
    }
  } catch {
    // ignore malformed lines
  }
});
`,
  );
  return pluginDir;
}

function writeSampleToolDir(parentDir, slug, version = "1.0.0") {
  const toolDir = join(parentDir, `tool-${slug}-${version}`);
  mkdirSync(toolDir, { recursive: true });
  writeFileSync(
    join(toolDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        slug,
        title: "Demo CLI Tool",
        version,
        description: "Deterministic sample micro-tool for CLI archivePath test",
        entry: "index.mjs",
        ui: "schema",
        permissions: [],
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(toolDir, "index.mjs"),
    `export async function run(input) {
  return { echoed: String(input?.text ?? "hello"), version: ${JSON.stringify(version)} };
}
`,
  );
  return toolDir;
}

async function mcpRpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

async function callMcpTool(url, token, name, args = {}) {
  const json = await mcpRpc(url, token, "tools/call", { name, arguments: args });
  assert.equal(json.error, undefined, `MCP error for ${name}: ${JSON.stringify(json.error)}`);
  assert.equal(json.result?.isError, undefined, `MCP tool error for ${name}: ${JSON.stringify(json.result)}`);
  return JSON.parse(json.result.content[0].text);
}

test("CLI plugin, tool, and pack commands manage local .kplugin/.ktool/.kpack via archivePath", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "keyline-cli-ext-"));
  const engineDir = join(tmp, "engine-data");
  const packSrcDir = join(tmp, "pack-src-data");
  const fixturesDir = join(tmp, "fixtures");
  mkdirSync(fixturesDir, { recursive: true });

  const store = new AgentStore(engineDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const packStore = new AgentStore(packSrcDir);
  const packRegistry = new KeylinePluginRegistry({ dataDir: packSrcDir, disableSandbox: true });

  try {
    const manifest = await engine.localCliServer.start();
    assert.ok(manifest.port > 0);
    const bridgePath = join(engineDir, "cli-bridge.json");

    // 1. Build .kplugin v1.0.0 and v1.1.0 archives
    const pluginDirV1 = writeSamplePluginDir(fixturesDir, "demo-cli-plugin", "1.0.0", { elevated: true });
    const pluginDirV2 = writeSamplePluginDir(fixturesDir, "demo-cli-plugin", "1.1.0", { elevated: true });
    const kpluginV1Path = join(fixturesDir, "demo-cli-plugin-1.0.0.kplugin");
    const kpluginV2Path = join(fixturesDir, "demo-cli-plugin-1.1.0.kplugin");
    writeFileSync(kpluginV1Path, packKeylinePluginDir(pluginDirV1).archive);
    writeFileSync(kpluginV2Path, packKeylinePluginDir(pluginDirV2).archive);

    // 2. CLI plugin list (empty) -> inspect -> install -> list -> disable -> enable -> upgrade -> uninstall
    const initialList = await runKeylineCli(["plugin", "list", "--json", "--bridge", bridgePath]);
    assert.deepEqual(initialList.data, []);

    const inspected = await runKeylineCli(["plugin", "inspect", kpluginV1Path, "--json", "--bridge", bridgePath]);
    assert.equal(inspected.data.slug, "demo-cli-plugin");
    assert.equal(inspected.data.version, "1.0.0");
    assert.equal(inspected.data.checksumVerified, true);
    assert.equal(inspected.data.isUpgrade, false);

    const installed = await runKeylineCli(["plugin", "install", kpluginV1Path, "--json", "--bridge", bridgePath]);
    assert.equal(installed.data.slug, "demo-cli-plugin");
    assert.equal(installed.data.enabled, true);
    assert.equal(installed.data.checksumVerified, true);

    const afterInstallList = await runKeylineCli(["plugin", "list", "--bridge", bridgePath]);
    assert.match(afterInstallList.output, /demo-cli-plugin v1\.0\.0/);

    const disabled = await runKeylineCli(["plugin", "disable", "demo-cli-plugin", "--json", "--bridge", bridgePath]);
    assert.equal(disabled.data.enabled, false);

    const enabled = await runKeylineCli(["plugin", "enable", "demo-cli-plugin", "--json", "--bridge", bridgePath]);
    assert.equal(enabled.data.enabled, true);

    const upgraded = await runKeylineCli(["plugin", "install", kpluginV2Path, "--disable", "--json", "--bridge", bridgePath]);
    assert.equal(upgraded.data.manifest.version, "1.1.0");
    assert.equal(upgraded.data.enabled, false);

    // Also test installing from raw local directory
    const dirInstalled = await runKeylineCli(["plugin", "install", pluginDirV1, "--json", "--bridge", bridgePath]);
    assert.equal(dirInstalled.data.manifest.version, "1.0.0");
    assert.equal(dirInstalled.data.enabled, true);

    const dataDir = dirInstalled.data.dataDir;
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "marker.txt"), "temp");
    const uninstalled = await runKeylineCli(["plugin", "uninstall", "demo-cli-plugin", "--purge-data", "--json", "--bridge", bridgePath]);
    assert.equal(uninstalled.data.removed, true);
    assert.equal(existsSync(dataDir), false);

    // 3. Build .ktool archive and test CLI tool inspect / install / list / run
    const toolDir = writeSampleToolDir(fixturesDir, "demo-cli-tool", "1.0.0");
    const srcToolInput = importMicroToolPackage(toolDir, join(packSrcDir, "micro-tools"), "community_package");
    const srcToolRecord = packStore.workspace.upsertTool(srcToolInput);
    const exportedTool = exportMicroToolPackage(srcToolRecord);
    const ktoolPath = join(fixturesDir, exportedTool.filename);
    writeFileSync(ktoolPath, Buffer.from(exportedTool.archiveBase64, "base64"));

    const toolInspected = await runKeylineCli(["tool", "inspect", ktoolPath, "--json", "--bridge", bridgePath]);
    assert.equal(toolInspected.data.slug, "demo-cli-tool");
    assert.equal(toolInspected.data.checksumVerified, true);

    const toolInstalled = await runKeylineCli(["tool", "install", ktoolPath, "--json", "--bridge", bridgePath]);
    assert.equal(toolInstalled.data.slug, "demo-cli-tool");
    assert.equal(toolInstalled.data.scopeMode, "global");
    assert.equal(toolInstalled.data.projectId, undefined);

    const toolsListed = await runKeylineCli(["tool", "list", "--bridge", bridgePath]);
    assert.match(toolsListed.output, /demo-cli-tool/);

    // 4. Build .kpack archive (with plugin + tool) and test CLI pack inspect / install
    await packRegistry.importPlugin({ archivePath: kpluginV2Path, enable: false });
    const exportedPack = exportKpackArchive(
      packStore,
      {
        title: "CLI Bundle Demo",
        slug: "cli-bundle-demo",
        summary: "Contains sample plugin and micro-tool",
        toolIds: [srcToolRecord.id],
        pluginSlugs: ["demo-cli-plugin"],
      },
      packRegistry,
    );
    const kpackPath = join(fixturesDir, exportedPack.filename);
    writeFileSync(kpackPath, Buffer.from(exportedPack.archiveBase64, "base64"));

    const packInspected = await runKeylineCli(["pack", "inspect", kpackPath, "--json", "--bridge", bridgePath]);
    assert.equal(packInspected.data.source, "file");
    assert.equal(packInspected.data.preview.manifest.slug, "cli-bundle-demo");
    assert.equal(packInspected.data.preview.manifest.counts.plugins, 1);
    assert.equal(packInspected.data.preview.manifest.counts.tools, 1);
    assert.equal(packInspected.data.archiveBase64, undefined, "archivePath inspect should not bloat response with archiveBase64");

    const packInstalled = await runKeylineCli(["pack", "install", kpackPath, "--conflict", "overwrite", "--json", "--bridge", bridgePath]);
    assert.equal(packInstalled.data.templateSlug, "cli-bundle-demo");
    assert.equal(packInstalled.data.created.plugins.length, 1);
    assert.equal(packInstalled.data.created.plugins[0].slug, "demo-cli-plugin");

    const finalPlugins = await runKeylineCli(["plugin", "list", "--json", "--bridge", bridgePath]);
    assert.equal(finalPlugins.data.length, 1);
    assert.equal(finalPlugins.data[0].slug, "demo-cli-plugin");
    assert.equal(finalPlugins.data[0].manifest.version, "1.1.0");
  } finally {
    await packRegistry.stopAll();
    engine.close();
    packStore.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("MCP plugin and pack tools enforce readonly isolation and human approval gating", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "keyline-mcp-plugin-mgmt-"));
  const dataDir = join(tmp, "data");
  const packSrcDir = join(tmp, "pack-src");
  const cwdDir = join(tmp, "workspace");
  mkdirSync(cwdDir, { recursive: true });

  const store = new AgentStore(dataDir);
  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  const packStore = new AgentStore(packSrcDir);
  const packRegistry = new KeylinePluginRegistry({ dataDir: packSrcDir, disableSandbox: true });

  const approvals = [];
  let approvalDecision = "rejected";

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async (input) => {
      approvals.push(input);
      return approvalDecision;
    },
    onListPlugins: () => registry.listPlugins(),
    onInspectPlugin: (source) => registry.inspectImport(source),
    onInstallPlugin: (source) => registry.importPlugin(source),
    onTogglePlugin: (slug, enabled) => registry.togglePlugin(slug, enabled),
    onUninstallPlugin: (slug, opts) => registry.uninstallPlugin(slug, opts),
    onInspectPack: async (params) => {
      const buf = params.archivePath
        ? (await import("node:fs")).readFileSync(params.archivePath)
        : Buffer.from(params.archiveBase64 ?? "", "base64");
      return {
        source: "file",
        ...(params.archivePath ? { archivePath: params.archivePath } : {}),
        preview: inspectKpackArchive(store, buf, registry),
      };
    },
    onInstallPack: async (params) => {
      const buf = params.archivePath
        ? (await import("node:fs")).readFileSync(params.archivePath)
        : Buffer.from(params.archiveBase64 ?? "", "base64");
      return installKpackArchive(store, buf, { conflictMode: params.conflictMode ?? "rename_copy" }, registry);
    },
    listRunningAgentCounts: () => ({}),
  });

  try {
    // 1. Runtime permission classifier checks
    assert.deepEqual(
      classifyRuntimePermissionAction("mcp__keyline__keyline_list_plugins", "mcp", {}, "readonly"),
      { decision: "allow", actionKind: "extension_write" },
    );
    assert.deepEqual(
      classifyRuntimePermissionAction("mcp__keyline__keyline_install_plugin", "mcp", {}, "readonly"),
      { decision: "reject", actionKind: "tool_publish" },
    );
    assert.deepEqual(
      classifyRuntimePermissionAction("mcp__keyline__keyline_install_plugin", "mcp", {}, "workspace_write"),
      { decision: "allow", actionKind: "tool_publish" },
    );
    assert.deepEqual(
      classifyRuntimePermissionAction("mcp__keyline__keyline_install_pack", "mcp", {}, "readonly"),
      { decision: "reject", actionKind: "tool_publish" },
    );

    const org = store.workspace.listOrganizations()[0];
    const ownerAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "扩展管家",
      description: "负责管理插件与工具",
      systemPrompt: "你是扩展管家。",
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
    });
    const readonlyAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "只读审阅者",
      description: "只读检查扩展状态",
      systemPrompt: "你是只读审阅者。",
      executionSafetyMode: "readonly",
      mcpPolicy: { team: false, artifacts: true, memoryRead: true, memoryWrite: false, extensions: true, partnerAdmin: false },
    });

    // 2. Verify tools/list exposure & readonly filtering
    const roGrant = await bridge.issueToken({
      runId: "run-ro",
      channelId: "channel:general",
      agentId: readonlyAgent.id,
      role: "worker",
      agent: readonlyAgent,
      taskDir: cwdDir,
      cwd: cwdDir,
      externalTrustScope: "owner",
      hotContext: { unlockedToolsets: ["micro_tool_dev"] },
    });
    const roTools = new Set((await mcpRpc(roGrant.url, roGrant.token, "tools/list")).result.tools.map((t) => t.name));
    assert.ok(roTools.has("keyline_list_plugins"));
    assert.ok(roTools.has("keyline_inspect_plugin"));
    assert.ok(roTools.has("keyline_inspect_pack"));
    assert.ok(!roTools.has("keyline_install_plugin"));
    assert.ok(!roTools.has("keyline_toggle_plugin"));
    assert.ok(!roTools.has("keyline_uninstall_plugin"));
    assert.ok(!roTools.has("keyline_install_pack"));

    const grant = await bridge.issueToken({
      runId: "run-rw",
      channelId: "channel:general",
      agentId: ownerAgent.id,
      role: "leader",
      agent: ownerAgent,
      taskDir: cwdDir,
      cwd: cwdDir,
      externalTrustScope: "owner",
      hotContext: { unlockedToolsets: ["micro_tool_dev"] },
    });
    const rwTools = (await mcpRpc(grant.url, grant.token, "tools/list")).result.tools;
    const rwToolByName = new Map(rwTools.map((t) => [t.name, t.description]));
    for (const blockingName of [
      "keyline_install_plugin",
      "keyline_toggle_plugin",
      "keyline_uninstall_plugin",
      "keyline_install_pack",
    ]) {
      assert.match(rwToolByName.get(blockingName) ?? "", /yield_time_ms|polling/i);
    }

    // 3. Create sample .kplugin inside workspace (so relative archivePath resolution is tested too!)
    const pluginDir = writeSamplePluginDir(tmp, "demo-mcp-plugin", "1.0.0", { elevated: true });
    const kpluginRel = "demo-mcp-plugin.kplugin";
    writeFileSync(join(cwdDir, kpluginRel), packKeylinePluginDir(pluginDir).archive);

    const inspected = await callMcpTool(grant.url, grant.token, "keyline_inspect_plugin", {
      archivePath: kpluginRel,
    });
    assert.equal(inspected.preview.slug, "demo-mcp-plugin");
    assert.equal(inspected.preview.riskLevel, "elevated");
    assert.equal(inspected.preview.checksumVerified, true);
    assert.equal(approvals.length, 0);

    // 4. keyline_install_plugin rejected by user
    approvalDecision = "rejected";
    const installRejected = await callMcpTool(grant.url, grant.token, "keyline_install_plugin", {
      archivePath: kpluginRel,
      reason: "安装工作区示例插件",
    });
    assert.equal(installRejected.installed, false);
    assert.equal(installRejected.approved, false);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].actionKind, "tool_publish");
    assert.equal(approvals[0].detail.pluginSlug, "demo-mcp-plugin");
    assert.equal(registry.listPlugins().length, 0);

    // 5. keyline_install_plugin approved (installed disabled so we can test elevated toggle approval)
    approvalDecision = "approved";
    const installApproved = await callMcpTool(grant.url, grant.token, "keyline_install_plugin", {
      archivePath: kpluginRel,
      enable: false,
      reason: "先静默安装再测试启用",
    });
    assert.equal(installApproved.installed, true);
    assert.equal(installApproved.approved, true);
    assert.equal(installApproved.plugin.enabled, false);
    assert.equal(approvals.length, 2);

    const listed = await callMcpTool(grant.url, grant.token, "keyline_list_plugins", {});
    assert.equal(listed.count, 1);
    assert.equal(listed.plugins[0].slug, "demo-mcp-plugin");

    // 6. Enabling an elevated disabled plugin requires approval
    approvalDecision = "rejected";
    const toggleRejected = await callMcpTool(grant.url, grant.token, "keyline_toggle_plugin", {
      slug: "demo-mcp-plugin",
      enabled: true,
    });
    assert.equal(toggleRejected.updated, false);
    assert.equal(toggleRejected.approved, false);
    assert.equal(approvals.length, 3);

    approvalDecision = "approved";
    const toggleApproved = await callMcpTool(grant.url, grant.token, "keyline_toggle_plugin", {
      slug: "demo-mcp-plugin",
      enabled: true,
    });
    assert.equal(toggleApproved.updated, true);
    assert.equal(toggleApproved.plugin.enabled, true);
    assert.equal(approvals.length, 4);

    // Disabling requires no extra approval prompt
    const disabled = await callMcpTool(grant.url, grant.token, "keyline_toggle_plugin", {
      slug: "demo-mcp-plugin",
      enabled: false,
    });
    assert.equal(disabled.updated, true);
    assert.equal(disabled.plugin.enabled, false);
    assert.equal(approvals.length, 4);

    // 7. keyline_uninstall_plugin always requires approval
    approvalDecision = "rejected";
    const uninstallRejected = await callMcpTool(grant.url, grant.token, "keyline_uninstall_plugin", {
      slug: "demo-mcp-plugin",
      purgeData: true,
    });
    assert.equal(uninstallRejected.uninstalled, false);
    assert.equal(approvals.length, 5);
    assert.equal(registry.listPlugins().length, 1);

    approvalDecision = "approved";
    const uninstallApproved = await callMcpTool(grant.url, grant.token, "keyline_uninstall_plugin", {
      slug: "demo-mcp-plugin",
      purgeData: true,
    });
    assert.equal(uninstallApproved.uninstalled, true);
    assert.equal(uninstallApproved.purgedData, true);
    assert.equal(approvals.length, 6);
    assert.equal(registry.listPlugins().length, 0);

    // 8. keyline_inspect_pack & keyline_install_pack approval gating
    await packRegistry.importPlugin({ archivePath: join(cwdDir, kpluginRel), enable: false });
    const mcpToolDir = writeSampleToolDir(tmp, "demo-mcp-tool", "1.0.0");
    const mcpSrcTool = packStore.workspace.upsertTool(
      importMicroToolPackage(mcpToolDir, join(packSrcDir, "micro-tools"), "community_package"),
    );
    const exportedPack = exportKpackArchive(
      packStore,
      {
        title: "MCP Pack Demo",
        slug: "mcp-pack-demo",
        summary: "Pack with plugin and micro-tool for MCP approval test",
        toolIds: [mcpSrcTool.id],
        pluginSlugs: ["demo-mcp-plugin"],
      },
      packRegistry,
    );
    const kpackRel = "mcp-pack-demo.kpack";
    writeFileSync(join(cwdDir, kpackRel), Buffer.from(exportedPack.archiveBase64, "base64"));

    const packInspected = await callMcpTool(grant.url, grant.token, "keyline_inspect_pack", {
      archivePath: kpackRel,
    });
    assert.equal(packInspected.preview.slug, "mcp-pack-demo");
    assert.equal(packInspected.preview.counts.plugins, 1);
    assert.equal(packInspected.preview.counts.tools, 1);

    approvalDecision = "rejected";
    const packRejected = await callMcpTool(grant.url, grant.token, "keyline_install_pack", {
      archivePath: kpackRel,
      conflictMode: "overwrite",
    });
    assert.equal(packRejected.installed, false);
    assert.equal(packRejected.approved, false);
    assert.equal(approvals.length, 7);
    assert.equal(registry.listPlugins().length, 0);

    approvalDecision = "approved";
    const packApproved = await callMcpTool(grant.url, grant.token, "keyline_install_pack", {
      archivePath: kpackRel,
      conflictMode: "overwrite",
    });
    assert.equal(packApproved.installed, true);
    assert.equal(packApproved.approved, true);
    assert.equal(packApproved.result.created.plugins.length, 1);
    assert.equal(packApproved.result.created.tools.length, 1);
    assert.equal(approvals.length, 8);
    assert.equal(registry.listPlugins().length, 1);
  } finally {
    await bridge.close();
    await registry.stopAll();
    await packRegistry.stopAll();
    packStore.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
