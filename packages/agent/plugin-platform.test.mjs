import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateWhenClause,
  KeylinePluginRegistry,
  LOCAL_EXECUTION_BACKEND_ID,
  packKeylinePluginDir,
  validateKeylinePluginManifest,
} from "./plugins/index.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { hasMeaningfulWorkspaceChanges, inspectWorkspaceDiff } from "./workspace-diff.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PARENT_WORKSPACE = resolve(REPO_ROOT, "..", "..", "..");

function resolveSiblingPluginDir(name, predicate) {
  const candidates = [
    join(resolve(REPO_ROOT, ".."), name),
    join(resolve(REPO_ROOT, ".."), ".worktrees", "dev", name),
    join(PARENT_WORKSPACE, ".worktrees", "dev", name),
    join(PARENT_WORKSPACE, name),
  ];
  for (const dir of candidates) {
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (parsed?.kind === "plugin" && (!predicate || predicate(dir, parsed))) return dir;
    } catch {
      // Ignore unreadable sibling manifest
    }
  }
  return null;
}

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
    slug: "agent-wechat",
    name: "WeChat Connector",
    version: "1.0.0",
    category: "Connector",
    tagline: "WeChat connector plugin",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "bridge.mjs",
      permissions: ["net:localhost", "fs:data", "process:sidecar"],
      sidecar: { command: "wx", args: ["serve"] },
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
  const wechatDir = resolveSiblingPluginDir("Keyline-Agent-WeChat");
  const raw = wechatDir ? JSON.parse(readFileSync(join(wechatDir, "manifest.json"), "utf8")) : sampleManifest;
  const validated = validateKeylinePluginManifest(raw);
  assert.equal(validated.kind, "plugin");
  assert.equal(validated.slug, "agent-wechat");
  assert.equal(validated.runtime.mode, "daemon");
  assert.equal(validated.contributes.connectors?.length, 1);
  assert.equal(validated.runtime.sidecar?.command, "wx");

  // Legacy kind: "connector" must be rejected with zero compatibility fallback
  assert.throws(() => validateKeylinePluginManifest({
    ...raw,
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

test("Stage 1 end-to-end: Keyline-Worktree-Env isolates scope, keeps copied .env out of Diff, propagates ports, and runs teardown", async (t) => {
  const pluginDir = resolveSiblingPluginDir(
    "Keyline-Worktree-Env",
    (_dir, manifest) => manifest.version !== "0.1.0",
  );
  if (!pluginDir) {
    t.skip("Keyline-Worktree-Env (.kplugin) sibling repo not available in standalone checkout");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "kl-platform-stage1-"));
  const dataDir = join(tmp, "keyline-data");
  const stateDir = join(tmp, "state");
  const wsDir = join(tmp, "workspace");
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Test\n");
  // Intentionally NOT gitignored to verify Diff filtering hides identical copied .env from baseCwd
  writeFileSync(join(repoDir, ".env"), "APP_MODE=isolated\n");
  writeFileSync(join(repoDir, "keyline.env.yaml"), "ports:\n  - PORT\n  - API_PORT\nsetup: echo ready-$PORT > .hook-ready\nteardown: rm -f .hook-ready\n");

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@keyline.dev"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Keyline Test"], { cwd: repoDir });
  execFileSync("git", ["add", "README.md", "keyline.env.yaml"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  try {
    const packed = packKeylinePluginDir(pluginDir);
    const preview = registry.inspectImport({ archiveBuffer: packed.archive });
    assert.equal(preview.checksumVerified, true);
    assert.equal(preview.riskLevel, "elevated");
    assert.equal(preview.contributionSummary.workspaceHooks, 1);
    assert.equal(preview.contributionSummary.projectSettings, 1);

    await registry.importPlugin({ archiveBuffer: packed.archive, enable: true });

    // Non-project scratch run (no baseCwd, no worktree) must NOT allocate ports or inject badges
    const scratchWs = await prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsDir,
      runId: "run-scratch-chat",
      policy: "isolated_dir",
      briefMarkdown: "# Chat",
      attachments: [],
      runPrepareHooks: (input) => registry.runWorkspacePrepareHooks(input),
      runTeardownHooks: (input) => registry.runWorkspaceTeardownHooks(input),
    });
    assert.equal(scratchWs.usedWorktree, false);
    assert.equal(scratchWs.env, undefined);
    assert.equal(scratchWs.statusBadges, undefined);
    await scratchWs.cleanup();

    // Configure per-project basePort via Plugin projectSettings API
    const sections = registry.listProjectSettingsSections("proj-1");
    assert.equal(sections.length, 1);
    assert.equal(sections[0].sectionId, "worktree-env");
    registry.setProjectPluginSettings("proj-1", "keyline-worktree-env", "worktree-env", {
      enabled: true,
      basePort: 19400,
    });

    const wsA = await prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsDir,
      runId: "run-a",
      policy: "git_worktree",
      baseCwd: repoDir,
      projectId: "proj-1",
      briefMarkdown: "# Brief",
      attachments: [],
      runPrepareHooks: (input) => registry.runWorkspacePrepareHooks(input),
      runTeardownHooks: (input) => registry.runWorkspaceTeardownHooks(input),
    });
    const wsB = await prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsDir,
      runId: "run-b",
      policy: "git_worktree",
      baseCwd: repoDir,
      projectId: "proj-1",
      briefMarkdown: "# Brief",
      attachments: [],
      runPrepareHooks: (input) => registry.runWorkspacePrepareHooks(input),
      runTeardownHooks: (input) => registry.runWorkspaceTeardownHooks(input),
    });

    assert.equal(wsA.usedWorktree, true);
    assert.equal(wsB.usedWorktree, true);
    assert.equal(readFileSync(join(wsA.cwd, ".env"), "utf8"), "APP_MODE=isolated\n");
    assert.equal(readFileSync(join(wsA.cwd, ".hook-ready"), "utf8").trim(), `ready-${wsA.env?.PORT}`);
    assert.notEqual(wsA.env?.PORT, wsB.env?.PORT);
    assert.ok(wsA.statusBadges?.some((b) => b.action?.kind === "open_browser"));
    assert.ok(wsA.promptNotes?.some((n) => n.includes(`PORT=${wsA.env?.PORT}`)));

    // Copied .env identical to baseCwd must NOT appear in WorkspaceDiffSummary!
    const diffA = await inspectWorkspaceDiff(wsA.cwd, repoDir);
    assert.equal(diffA.files.some((f) => f.path === ".env"), false, "Copied .env must not pollute worktree diff");
    // Only .hook-ready (not in baseCwd) is untracked; after removing .hook-ready, worktree has zero meaningful changes
    rmSync(join(wsA.cwd, ".hook-ready"), { force: true });
    assert.equal(await hasMeaningfulWorkspaceChanges(wsA.cwd, repoDir), false);

    await wsA.cleanup();
    await wsB.cleanup();
  } finally {
    await registry.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Stage 2 end-to-end: Keyline-Terminal bundles xterm.js safely, streams monotonic PTY data, survives restart, and exposes MCP agentTools", async (t) => {
  const pluginDir = resolveSiblingPluginDir(
    "Keyline-Terminal",
    (dir) => existsSync(join(dir, "ui", "vendor")),
  );
  if (!pluginDir) {
    t.skip("Keyline-Terminal (.kplugin) sibling repo not available in standalone checkout");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "kl-platform-stage2-"));
  const dataDir = join(tmp, "keyline-data");
  const events = [];
  const registry1 = new KeylinePluginRegistry({
    dataDir,
    disableSandbox: true,
    onEvent: (ev) => events.push(ev),
  });
  let registry2;
  let mcpBridge;
  try {
    const packed = packKeylinePluginDir(pluginDir);
    const preview = registry1.inspectImport({ archiveBuffer: packed.archive });
    assert.equal(preview.checksumVerified, true);
    assert.equal(preview.supportsSidecar, true);
    assert.equal(preview.sidecarDetached, true);
    assert.equal(preview.contributionSummary.workspacePanels, 1);
    assert.equal(preview.contributionSummary.contextActions, 2);
    assert.equal(preview.contributionSummary.agentTools, 2);

    await registry1.importPlugin({ archiveBuffer: packed.archive, enable: true });

    // Non-developer chat (no workspace, no worktree, no async command) sees ZERO terminal chrome
    const nonDevContribs = registry1.resolveWorkspaceContributions(makeSnapshot());
    assert.equal(nonDevContribs.panels.length, 0);
    assert.equal(nonDevContribs.actions["async_command.actions"].length, 0);
    assert.equal(nonDevContribs.actions["workspace_diff.actions"].length, 0);

    // Code task with worktree + running async command organically surfaces bottom drawer & takeover buttons
    const devContribs = registry1.resolveWorkspaceContributions(makeSnapshot({
      cwd: tmp,
      usedWorktree: true,
      activeAsyncCommands: [{ jobId: "acmd_1", label: "dev", command: "npm run dev", cwd: tmp }],
    }));
    assert.equal(devContribs.panels.length, 1);
    assert.equal(devContribs.panels[0].slot, "conversation.bottom_drawer");
    assert.equal(devContribs.actions["async_command.actions"][0].actionId, "takeover_async_command");
    assert.equal(devContribs.actions["workspace_diff.actions"][0].actionId, "resolve_diff_conflict");

    // Sandboxed HTML bundles xterm.js + FitAddon + WebLinksAddon and injects window.keylinePlugin bridge with onShown
    const panelHtml = registry1.buildPluginPanelHtml("keyline-terminal", "terminal");
    assert.match(panelHtml.html, /window\.keylinePlugin/);
    assert.match(panelHtml.html, /onShown/);
    assert.match(panelHtml.html, /FitAddon/);
    assert.match(panelHtml.html, /WebLinksAddon/);
    assert.doesNotMatch(panelHtml.html, /<script[^>]*src=/i, "All local plugin scripts must be inlined");
    assert.doesNotMatch(panelHtml.html, /<link[^>]*rel=["']stylesheet["']/i, "All local plugin stylesheets must be inlined");

    // Spawn real interactive PTY and receive live output over plugin-event bus
    const pane = await registry1.invokePluginRpc("keyline-terminal", "terminal.createPane", {
      workspaceKey: "ws-e2e",
      cwd: tmp,
      command: "/bin/sh",
      args: [],
      env: { PORT: "5288" },
    });
    await registry1.invokePluginRpc("keyline-terminal", "terminal.write", {
      paneId: pane.paneId,
      data: "echo KEYLINE_E2E_$PORT\r",
    });
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(events.some((e) => e.pluginSlug === "keyline-terminal" && e.event === "pty.data"));

    // Verify plugin agentTools are genuinely exposed & callable through LocalMcpBridge!
    const store = new AgentStore(join(tmp, "mcp-store"));
    const ownerAgent = store.workspace.listAgents()[0];
    mcpBridge = new LocalMcpBridge(store, {
      onSubmitRelay: () => ({}),
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listPluginAgentTools: () => registry1.listPluginAgentTools(),
      callPluginAgentTool: (slug, toolName, args, ctx) => registry1.callPluginAgentTool(slug, toolName, args, ctx),
    });
    const mcpEndpoint = await mcpBridge.issueToken({
      runId: "run-mcp-plugin",
      rootTaskId: "ws-e2e",
      cwd: tmp,
      channelId: "ch-1",
      agentId: ownerAgent.id,
      agent: ownerAgent,
      externalTrustScope: "owner",
    });
    const listResp = await fetch(mcpEndpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mcpEndpoint.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }).then((r) => r.json());
    const toolNames = (listResp.result?.tools ?? []).map((item) => item.name);
    assert.ok(toolNames.includes("terminal_list_panes"), "terminal_list_panes must be exposed in MCP tools/list");
    assert.ok(toolNames.includes("terminal_read_screen"), "terminal_read_screen must be exposed in MCP tools/list");

    const callResp = await fetch(mcpEndpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mcpEndpoint.token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "terminal_read_screen", arguments: { paneId: pane.paneId } },
      }),
    }).then((r) => r.json());
    const parsedMcpPayload = JSON.parse(callResp.result?.content?.[0]?.text || "{}");
    assert.match(parsedMcpPayload.output || "", /KEYLINE_E2E_5288/);

    // Simulate planned Keyline restart: detach bridge while keeping Rust PTY sidecar alive
    await registry1.stopAll({ preserveDetachedSidecars: true });

    registry2 = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
    registry2.loadInstalledPlugins();
    const listed = await registry2.invokePluginRpc("keyline-terminal", "terminal.listPanes", { workspaceKey: "ws-e2e" });
    assert.equal(listed.panes.length, 1);
    assert.equal(listed.panes[0].alive, true);
    const readRes = await registry2.callPluginAgentTool("keyline-terminal", "terminal_read_screen", { paneId: pane.paneId }, { rootTaskId: "ws-e2e" });
    assert.match(readRes.output, /KEYLINE_E2E_5288/);

    await registry2.invokePluginRpc("keyline-terminal", "terminal.closePane", { paneId: pane.paneId });
  } finally {
    await mcpBridge?.close?.();
    await registry1.stopAll({ preserveDetachedSidecars: false });
    if (registry2) await registry2.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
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
