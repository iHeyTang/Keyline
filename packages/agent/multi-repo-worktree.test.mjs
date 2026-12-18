import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  discoverSubGitRepos,
  inspectWorkspaceTopologySync,
  isMultiRepoUmbrellaSync,
  matchMultiRepoWorktrees,
} from "./multi-repo-git.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";
import {
  applyWorkspaceChanges,
  discardWorkspaceChanges,
  hasMeaningfulWorkspaceChanges,
  inspectWorkspaceDiff,
} from "./workspace-diff.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

function initGitRepo(dir, initialFile, content) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, initialFile), content, "utf8");
  execFileSync("git", ["init", "-q", "-b", "dev"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@keyline.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Keyline Test"], { cwd: dir });
  execFileSync("git", ["add", initialFile], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("multi-repo umbrella topology, isolation, and multi-repo diff/apply/branch/discard work end-to-end", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "kl-multi-wt-"));
  const umbrellaDir = join(tmp, "superun");
  const repoA = join(umbrellaDir, "app-web");
  const repoB = join(umbrellaDir, "app-api");
  const wtGroup = join(umbrellaDir, ".worktrees", "getui-push");
  const wtA = join(wtGroup, "app-web");
  const wtB = join(wtGroup, "app-api");
  const stateDir = join(tmp, "state");
  const wsDir = join(tmp, "ws");

  try {
    initGitRepo(repoA, "index.ts", "export const ver = 1;\n");
    initGitRepo(repoB, "server.ts", "export const port = 3000;\n");
    // Unrelated plain folder inside umbrella
    mkdirSync(join(umbrellaDir, "docs"), { recursive: true });
    writeFileSync(join(umbrellaDir, "docs", "note.txt"), "hello");

    assert.equal(isMultiRepoUmbrellaSync(umbrellaDir), true);
    const rootTopo = inspectWorkspaceTopologySync(umbrellaDir);
    assert.equal(rootTopo.mode, "multi_repo_root");
    assert.equal(rootTopo.isMultiRepo, true);
    assert.equal(rootTopo.isWorktree, false);
    assert.deepEqual(rootTopo.subRepoNames, ["app-api", "app-web"]);

    const discovered = await discoverSubGitRepos(umbrellaDir);
    assert.deepEqual(discovered.map((r) => r.name), ["app-api", "app-web"]);

    // Preparing isolated workspace on umbrella root must NOT emit false non-git snapshot warning
    const rootPrep = await prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsDir,
      runId: "run-umbrella-root",
      policy: "isolated_dir",
      baseCwd: umbrellaDir,
      briefMarkdown: "test",
      attachments: [],
    });
    assert.equal(rootPrep.cwd, umbrellaDir);
    assert.equal(rootPrep.usedWorktree, false);
    assert.equal(rootPrep.isolationWarning, undefined);
    await rootPrep.cleanup();

    // Create coordinated feature worktree group with same branch across both repos
    mkdirSync(wtGroup, { recursive: true });
    execFileSync("git", ["-C", repoA, "worktree", "add", "-b", "feat/getui-push", wtA, "dev"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoB, "worktree", "add", "-b", "feat/getui-push", wtB, "dev"], { stdio: "ignore" });

    const groupTopo = inspectWorkspaceTopologySync(wtGroup, umbrellaDir);
    assert.equal(groupTopo.mode, "multi_repo_worktree");
    assert.equal(groupTopo.isWorktree, true);
    assert.equal(groupTopo.isMultiRepo, true);
    assert.equal(groupTopo.worktreeGroupName, "getui-push");
    assert.equal(groupTopo.matchedRepoCount, 2);

    const matched = await matchMultiRepoWorktrees(wtGroup, umbrellaDir);
    assert.equal(matched.length, 2);
    assert.equal(matched[0].branch, "feat/getui-push");

    // Preparing execution workspace with boundWorktreeCwd preserves persistent user worktree
    let hookInputSeen = null;
    const boundPrep = await prepareExecutionWorkspace({
      stateDir,
      workspaceDir: wsDir,
      runId: "run-bound-group",
      policy: "isolated_dir",
      baseCwd: umbrellaDir,
      boundWorktreeCwd: wtGroup,
      briefMarkdown: "test",
      attachments: [],
      runPrepareHooks: async (input) => {
        hookInputSeen = input;
        return { env: { PORT: "5199" }, extraWritableDirs: [], promptNotes: [], metadata: {}, statusBadges: [], warnings: [] };
      },
    });
    assert.equal(boundPrep.cwd, wtGroup);
    assert.equal(boundPrep.usedWorktree, true);
    assert.equal(boundPrep.persistentWorktree, true);
    assert.equal(hookInputSeen?.baseCwd, umbrellaDir);
    assert.equal(hookInputSeen?.cwd, wtGroup);
    assert.equal(hookInputSeen?.usedWorktree, true);
    await boundPrep.cleanup();
    assert.equal(existsSync(wtA), true, "cleanup must never delete user-managed named worktree");

    // Copy identical .env into wtA (must be ignored by diff) and edit files in BOTH repos
    writeFileSync(join(repoA, ".env"), "SECRET=1\n");
    writeFileSync(join(wtA, ".env"), "SECRET=1\n");
    writeFileSync(join(wtA, "index.ts"), "export const ver = 2;\n");
    writeFileSync(join(wtB, "server.ts"), "export const port = 4000;\n");
    writeFileSync(join(wtB, "push.ts"), "export const push = true;\n");

    assert.equal(await hasMeaningfulWorkspaceChanges(wtGroup, umbrellaDir), true);

    const diff = await inspectWorkspaceDiff(wtGroup, umbrellaDir);
    assert.equal(diff.isGitWorktree, true);
    assert.equal(diff.isMultiRepo, true);
    assert.equal(diff.repos?.length, 2);
    assert.deepEqual(diff.files.map((f) => f.path).sort(), [
      "app-api/push.ts",
      "app-api/server.ts",
      "app-web/index.ts",
    ]);
    assert.equal(diff.files.some((f) => f.path.endsWith(".env")), false);

    // Direct apply into target repos (only app-web/index.ts)
    const applyOne = await applyWorkspaceChanges(wtGroup, umbrellaDir, ["app-web/index.ts"]);
    assert.deepEqual(applyOne.appliedFiles, ["app-web/index.ts"]);
    assert.equal(readFileSync(join(repoA, "index.ts"), "utf8"), "export const ver = 2;\n");
    assert.equal(readFileSync(join(repoB, "server.ts"), "utf8"), "export const port = 3000;\n");

    // Conflict detection blocks overwriting modified target file
    writeFileSync(join(wtA, "index.ts"), "export const ver = 3;\n");
    const conflictRes = await applyWorkspaceChanges(wtGroup, umbrellaDir, ["app-web/index.ts"]);
    assert.deepEqual(conflictRes.conflicts, ["app-web/index.ts"]);

    // Commit remaining changes onto current feature branch feat/getui-push in app-api
    const branchRes = await applyWorkspaceChanges(wtGroup, umbrellaDir, ["app-api/server.ts", "app-api/push.ts"], {
      branchName: "feat/getui-push",
      commitMessage: "feat: add getui push api",
    });
    assert.equal(branchRes.branchName, "feat/getui-push");
    assert.equal(branchRes.appliedFiles.length, 2);

    // Discard cleans uncommitted worktree edits without deleting the named worktree group directories
    const discardRes = await discardWorkspaceChanges(wtGroup, umbrellaDir);
    assert.equal(discardRes.discarded, true);
    assert.equal(discardRes.removedWorktree, false);
    assert.equal(existsSync(wtA), true);
    assert.equal(existsSync(wtB), true);
    assert.equal(await hasMeaningfulWorkspaceChanges(wtGroup, umbrellaDir), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentEngine matter_set_workspace_path binds multi-repo worktree group and resolves diff + workspace context", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "kl-engine-mwt-"));
  const dataDir = join(tmp, "data");
  const umbrellaDir = join(tmp, "superun");
  const repoA = join(umbrellaDir, "mobile");
  const wtGroup = join(umbrellaDir, ".worktrees", "push-v2");
  const wtA = join(wtGroup, "mobile");

  initGitRepo(repoA, "app.ts", "export const a = 1;\n");
  mkdirSync(wtGroup, { recursive: true });
  execFileSync("git", ["-C", repoA, "worktree", "add", "-b", "feat/push-v2", wtA, "dev"], { stdio: "ignore" });

  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = engine.handle("organization_upsert", { name: "研发团队", mission: "交付" });
    const project = engine.handle("project_upsert", {
      orgId: org.id,
      name: "Superun",
      defaultCwd: umbrellaDir,
    });
    const defaultChannelId = store.workspace.listChannels()[0].id;
    const matterTask = store.background.createTask({
      orgId: org.id,
      requestId: "req-multi-wt-1",
      channelId: defaultChannelId,
      title: "个推需求",
      text: "接入个推",
      taskKind: "matter",
      projectId: project.id,
      workspaceMode: "isolated_dir",
    }, Date.now());

    // Initially on umbrella root: isMultiRepo=true, usedWorktree=false
    const beforeContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.equal(beforeContribs.context.isMultiRepo, true);
    assert.equal(beforeContribs.context.usedWorktree, false);
    assert.equal(beforeContribs.context.subRepoCount, 1);

    // Bind Matter to the multi-repo worktree group
    const boundRes = await engine.handle("matter_set_workspace_path", {
      taskId: matterTask.id,
      workspacePath: wtGroup,
    });
    assert.equal(boundRes.workspacePath, wtGroup);

    const afterContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.equal(afterContribs.context.usedWorktree, true);
    assert.equal(afterContribs.context.isMultiRepo, true);
    assert.equal(afterContribs.context.worktreeGroupName, "push-v2");
    assert.equal(afterContribs.context.baseCwd, umbrellaDir);
    assert.equal(afterContribs.context.cwd, wtGroup);

    // Edit file inside bound worktree -> matter_workspace_diff immediately aggregates it
    writeFileSync(join(wtA, "app.ts"), "export const a = 2;\n");
    const diff = await engine.handle("matter_workspace_diff", { taskId: matterTask.id });
    assert.equal(diff.isGitWorktree, true);
    assert.equal(diff.isMultiRepo, true);
    assert.deepEqual(diff.files.map((f) => f.path), ["mobile/app.ts"]);

    // Unbind returns cleanly to project root
    const unbound = await engine.handle("matter_set_workspace_path", {
      taskId: matterTask.id,
      workspacePath: null,
    });
    assert.equal(unbound.workspacePath, null);
  } finally {
    engine.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Full closed-loop with Keyline-Worktree-Env v0.3.0: sidebar panel, static header badge, plugin_rpc createGroup, bindMatterWorkspace, live ports, and multi-repo diff", async (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const candidatePluginDirs = [
    resolve(repoRoot, "..", "Keyline-Worktree-Env"),
    resolve(repoRoot, "..", "..", "dev", "Keyline-Worktree-Env"),
    resolve(repoRoot, "..", "..", "..", "Keyline-Worktree-Env"),
  ];
  const pluginDir = candidatePluginDirs.find((d) => {
    if (!existsSync(join(d, "manifest.json"))) return false;
    try {
      const m = JSON.parse(readFileSync(join(d, "manifest.json"), "utf8"));
      return Array.isArray(m.contributes?.workspacePanels) && m.contributes.workspacePanels.some((p) => p.id === "worktrees");
    } catch {
      return false;
    }
  });
  if (!pluginDir) {
    t.skip("Keyline-Worktree-Env v0.3.0 sibling checkout not found");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "kl-e2e-mwt-plugin-"));
  const dataDir = join(tmp, "data");
  const umbrellaDir = join(tmp, "superun");
  const repoA = join(umbrellaDir, "web-client");
  const repoB = join(umbrellaDir, "push-service");
  initGitRepo(repoA, "main.ts", "export const web = 1;\n");
  initGitRepo(repoB, "srv.ts", "export const srv = 1;\n");
  writeFileSync(join(repoA, ".env"), "WEB_KEY=abc\n");
  writeFileSync(join(repoB, ".env"), "SRV_KEY=xyz\n");

  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    await engine.plugins.importPlugin({ directoryPath: pluginDir });
    const org = engine.handle("organization_upsert", { name: "Superun Org", mission: "Build" });
    const project = engine.handle("project_upsert", {
      orgId: org.id,
      name: "Superun",
      defaultCwd: umbrellaDir,
    });
    const defaultChannelId = store.workspace.listChannels()[0].id;
    const matterTask = store.background.createTask({
      orgId: org.id,
      requestId: "req-e2e-mwt-1",
      channelId: defaultChannelId,
      title: "多仓个推需求",
      text: "跨仓库开发个推",
      taskKind: "matter",
      projectId: project.id,
      workspaceMode: "isolated_dir",
    }, Date.now());

    // 1. Before creating any worktree: sidebar panel + clickable multi-repo header badge both surface automatically
    const preContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.ok(
      preContribs.panels.some((p) => p.pluginSlug === "keyline-worktree-env" && p.panelId === "worktrees" && p.slot === "conversation.sidebar"),
      "Worktree sidebar panel must appear for multi-repo workspace",
    );
    assert.ok(
      preContribs.badges.some((b) => b.pluginSlug === "keyline-worktree-env" && b.action?.kind === "open_panel" && b.action?.panelId === "worktrees"),
      "Clickable multi-repo Worktree header badge must appear before any run starts",
    );

    // 2. WebView panel HTML renders with bindMatterWorkspace & openPanel bridge APIs
    const panelHtml = await engine.handle("plugin_panel_html", {
      pluginSlug: "keyline-worktree-env",
      panelId: "worktrees",
    });
    assert.equal(panelHtml.slot, "conversation.sidebar");
    assert.match(panelHtml.html, /bindMatterWorkspace/);
    assert.match(panelHtml.html, /kwt-shell/);

    // 3. Create coordinated multi-repo worktree group via live plugin_rpc
    const created = await engine.handle("plugin_rpc", {
      pluginSlug: "keyline-worktree-env",
      rpcMethod: "worktree.createGroup",
      params: {
        rootDir: umbrellaDir,
        activeCwd: umbrellaDir,
        branchName: "feat/getui-v2",
        repoNames: ["web-client", "push-service"],
        baseBranch: "dev",
      },
    });
    assert.equal(created.ok, true);
    assert.equal(created.created.length, 2);
    assert.equal(existsSync(join(created.groupDir, "web-client", ".env")), true);
    assert.equal(existsSync(join(created.groupDir, "push-service", ".env")), true);

    // 4. Bind Matter workspace to the new multi-repo worktree group
    await engine.handle("matter_set_workspace_path", {
      taskId: matterTask.id,
      workspacePath: created.groupDir,
    });

    // 5. Contributions immediately show active group badge + conflict-free port badge!
    const postContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.equal(postContribs.context.usedWorktree, true);
    assert.equal(postContribs.context.worktreeGroupName, "getui-v2");
    assert.ok(postContribs.badges.some((b) => b.action?.kind === "open_panel" && b.label.includes("getui-v2")));
    assert.ok(postContribs.badges.some((b) => b.action?.kind === "open_browser"));

    // 6. Edit files across both sub-repos -> matter_workspace_diff aggregates both cleanly
    writeFileSync(join(created.groupDir, "web-client", "main.ts"), "export const web = 2;\n");
    writeFileSync(join(created.groupDir, "push-service", "srv.ts"), "export const srv = 2;\n");
    const diff = await engine.handle("matter_workspace_diff", { taskId: matterTask.id });
    assert.equal(diff.isMultiRepo, true);
    assert.deepEqual(diff.files.map((f) => f.path).sort(), ["push-service/srv.ts", "web-client/main.ts"]);
  } finally {
    engine.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
