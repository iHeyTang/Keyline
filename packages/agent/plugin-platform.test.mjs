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
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PARENT_WORKSPACE = resolve(REPO_ROOT, "..", "..", "..");

function resolveSiblingPluginDir(name) {
  const candidates = [
    join(resolve(REPO_ROOT, ".."), name),
    join(PARENT_WORKSPACE, name),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "manifest.json"))) return dir;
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

  const codeCtx = makeSnapshot({ cwd: "/tmp/repo", usedWorktree: true, backendId: "ext:keyline-remote-workspace:docker", backendIsolation: "container" });
  assert.equal(evaluateWhenClause("project.hasWorkspace || matter.hasWorktree", codeCtx), true);
  assert.equal(evaluateWhenClause("matter.hasWorktree && backend.isContainer", codeCtx), true);
  assert.equal(evaluateWhenClause("backend.id == 'ext:keyline-remote-workspace:docker'", codeCtx), true);
  assert.equal(evaluateWhenClause("task.hasAsyncCommand", codeCtx), false);

  // Invalid / malicious syntax must fail closed
  assert.equal(evaluateWhenClause("process.exit(1)", codeCtx), false);
  assert.equal(evaluateWhenClause("project.hasWorkspace ; true", codeCtx), false);
});

test("validateKeylinePluginManifest validates unified .klplugin connector manifests and rejects legacy kind: connector", () => {
  const wechatDir = resolveSiblingPluginDir("Keyline-Agent-WeChat");
  assert.ok(wechatDir, "Keyline-Agent-WeChat sibling repo must exist");
  const raw = JSON.parse(readFileSync(join(wechatDir, "manifest.json"), "utf8"));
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

test("Stage 1 end-to-end: Keyline-Worktree-Env plugin integrates into prepareExecutionWorkspace hooks, env propagation, project settings, and teardown", async () => {
  const pluginDir = resolveSiblingPluginDir("Keyline-Worktree-Env");
  assert.ok(pluginDir, "Keyline-Worktree-Env sibling repo must exist");

  const tmp = mkdtempSync(join(tmpdir(), "kl-platform-stage1-"));
  const dataDir = join(tmp, "keyline-data");
  const stateDir = join(tmp, "state");
  const wsDir = join(tmp, "workspace");
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Test\n");
  writeFileSync(join(repoDir, ".env"), "APP_MODE=isolated\n");
  writeFileSync(join(repoDir, "keyline.env.yaml"), "ports:\n  - PORT\n  - API_PORT\nsetup: echo ready-$PORT > .hook-ready\n");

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

    await wsA.cleanup();
    await wsB.cleanup();
  } finally {
    await registry.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Stage 2 end-to-end: Keyline-Terminal plugin injects organic WebView panel + context actions, streams live PTY, and survives detached restart", async () => {
  const pluginDir = resolveSiblingPluginDir("Keyline-Terminal");
  assert.ok(pluginDir, "Keyline-Terminal sibling repo must exist");

  const tmp = mkdtempSync(join(tmpdir(), "kl-platform-stage2-"));
  const dataDir = join(tmp, "keyline-data");
  const events = [];
  const registry1 = new KeylinePluginRegistry({
    dataDir,
    disableSandbox: true,
    onEvent: (ev) => events.push(ev),
  });
  let registry2;
  try {
    const packed = packKeylinePluginDir(pluginDir);
    const preview = registry1.inspectImport({ archiveBuffer: packed.archive });
    assert.equal(preview.checksumVerified, true);
    assert.equal(preview.supportsSidecar, true);
    assert.equal(preview.sidecarDetached, true);
    assert.equal(preview.contributionSummary.workspacePanels, 1);
    assert.equal(preview.contributionSummary.contextActions, 2);

    await registry1.importPlugin({ archiveBuffer: packed.archive, enable: true });

    // Non-developer chat (no workspace, no worktree, no async command) sees ZERO terminal chrome!
    const nonDevContribs = registry1.resolveWorkspaceContributions(makeSnapshot());
    assert.equal(nonDevContribs.panels.length, 0);
    assert.equal(nonDevContribs.actions["async_command.actions"].length, 0);
    assert.equal(nonDevContribs.actions["workspace_diff.actions"].length, 0);

    // Code task with worktree + running async command organically surfaces bottom drawer & takeover buttons!
    const devContribs = registry1.resolveWorkspaceContributions(makeSnapshot({
      cwd: tmp,
      usedWorktree: true,
      activeAsyncCommands: [{ jobId: "acmd_1", label: "dev", command: "npm run dev", cwd: tmp }],
    }));
    assert.equal(devContribs.panels.length, 1);
    assert.equal(devContribs.panels[0].slot, "conversation.bottom_drawer");
    assert.equal(devContribs.actions["async_command.actions"][0].actionId, "takeover_async_command");
    assert.equal(devContribs.actions["workspace_diff.actions"][0].actionId, "resolve_diff_conflict");

    // Sandboxed HTML bundles CSS/JS and injects window.keylinePlugin bridge
    const panelHtml = registry1.buildPluginPanelHtml("keyline-terminal", "terminal");
    assert.match(panelHtml.html, /window\.keylinePlugin/);
    assert.match(panelHtml.html, /TerminalBuffer/);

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

    // Simulate planned Keyline restart: detach bridge while keeping Rust PTY sidecar alive!
    await registry1.stopAll({ preserveDetachedSidecars: true });

    registry2 = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
    registry2.loadInstalledPlugins();
    const listed = await registry2.invokePluginRpc("keyline-terminal", "terminal.listPanes", { workspaceKey: "ws-e2e" });
    assert.equal(listed.panes.length, 1);
    assert.equal(listed.panes[0].alive, true);
    const readRes = await registry2.callPluginAgentTool("keyline-terminal", "terminal_read_screen", { paneId: pane.paneId });
    assert.match(readRes.output, /KEYLINE_E2E_5288/);

    await registry2.invokePluginRpc("keyline-terminal", "terminal.closePane", { paneId: pane.paneId });
  } finally {
    await registry1.stopAll({ preserveDetachedSidecars: false });
    if (registry2) await registry2.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Stage 3 end-to-end: Keyline-Remote-Workspace registers Docker/Apple Container/SSH ExecutionBackends with project/partner bindings", async () => {
  const pluginDir = resolveSiblingPluginDir("Keyline-Remote-Workspace");
  assert.ok(pluginDir, "Keyline-Remote-Workspace sibling repo must exist");

  const tmp = mkdtempSync(join(tmpdir(), "kl-platform-stage3-"));
  const dataDir = join(tmp, "keyline-data");
  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  try {
    // Before installing any backend plugin, only built-in "local" exists
    assert.deepEqual(registry.listExecutionBackends().map((b) => b.id), ["local"]);

    const packed = packKeylinePluginDir(pluginDir);
    const preview = registry.inspectImport({ archiveBuffer: packed.archive });
    assert.equal(preview.checksumVerified, true);
    assert.equal(preview.contributionSummary.executionBackends, 3);

    await registry.importPlugin({ archiveBuffer: packed.archive, enable: true });

    const ids = registry.listExecutionBackends().map((b) => b.id);
    assert.deepEqual(ids, [
      "local",
      "ext:keyline-remote-workspace:docker",
      "ext:keyline-remote-workspace:apple-container",
      "ext:keyline-remote-workspace:ssh",
    ]);

    // Verify Project > Partner > Default binding precedence
    registry.setPartnerExecutionBackend("agent:coder", "ext:keyline-remote-workspace:docker", { image: "node:22-bookworm" });
    assert.equal(
      registry.getExecutionBackendBinding({ agentId: "agent:coder" }).backendId,
      "ext:keyline-remote-workspace:docker",
    );
    registry.setProjectExecutionBackend("proj-gpu", "ext:keyline-remote-workspace:ssh", { host: "gpu-01", remoteRepoPath: "/srv/app" });
    assert.equal(
      registry.getExecutionBackendBinding({ projectId: "proj-gpu", agentId: "agent:coder" }).backendId,
      "ext:keyline-remote-workspace:ssh",
    );
  } finally {
    await registry.stopAll({ preserveDetachedSidecars: false });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
