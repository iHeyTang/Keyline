import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";

function initGitRepo(dir, initialFile, content) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, initialFile), content, "utf8");
  execFileSync("git", ["init", "-q", "-b", "dev"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@keyline.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Keyline Test"], { cwd: dir });
  execFileSync("git", ["add", initialFile], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("Pure domain-agnostic Workspace SPI works for non-Git folder workflows (onResolve, onContext, workspaceDiff, persistentWorkspace)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "kl-generic-spi-"));
  const dataDir = join(tmp, "data");
  const designRoot = join(tmp, "brand-assets");
  const draftVersion = join(designRoot, "versions", "v2-launch");
  const pluginDir = join(tmp, "design-versions-plugin");

  mkdirSync(draftVersion, { recursive: true });
  writeFileSync(join(designRoot, "copy.md"), "Old tagline\n");
  writeFileSync(join(draftVersion, "copy.md"), "New launch tagline\n");
  mkdirSync(join(pluginDir, "ui"), { recursive: true });
  writeFileSync(join(pluginDir, "ui", "index.html"), "<html><body>Design Versions</body></html>");
  writeFileSync(join(pluginDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "plugin",
    slug: "design-versions-demo",
    name: "Design Versions Demo",
    shortName: "Versions",
    version: "1.0.0",
    category: "设计协作",
    tagline: "Non-Git versioned folder workflow via generic Keyline Workspace SPI",
    riskLevel: "elevated",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "plugin.mjs",
      permissions: ["fs:project", "workspace:hooks", "ui:webview"],
    },
    contributes: {
      workspacePanels: [
        {
          id: "versions",
          title: "版本目录",
          slot: "conversation.sidebar",
          ui: "webview",
          entry: "ui/index.html",
          when: "plugin.design.hasVersions",
        },
      ],
      workspaceHooks: [
        { events: ["onResolve", "onContext"], label: "Design Version Resolver", priority: 100 },
      ],
      workspaceDiff: [
        { id: "design-diff", label: "Design Copy Diff", priority: 100 },
      ],
      statusBadges: [
        {
          id: "version-pill",
          slot: "matter.header",
          label: "版本 · {design.activeVersion}",
          when: "plugin.design.hasVersions",
          targetPanelId: "versions",
          tone: "accent",
        },
      ],
    },
  }));
  writeFileSync(join(pluginDir, "plugin.mjs"), `
import { existsSync, readFileSync, copyFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  if (req.method === "plugin.initialize") return reply({ ok: true, protocolVersion: 1 });
  if (req.method === "plugin.shutdown") { reply({ ok: true }); setTimeout(() => process.exit(0), 10); return; }
  if (req.method === "workspace.onContext") {
    const cwd = req.params.cwd || "";
    const base = req.params.baseCwd || "";
    const hasVersions = Boolean(base && existsSync(join(base, "versions")));
    const activeVersion = cwd && base && cwd !== base ? basename(cwd) : "main";
    return reply({
      usedWorktree: Boolean(cwd && base && cwd !== base),
      contextVars: { "design.hasVersions": hasVersions, "design.activeVersion": activeVersion },
    });
  }
  if (req.method === "workspace.onResolve") {
    const bound = req.params.boundWorkspacePath;
    const base = req.params.baseCwd;
    if (bound && base && bound !== base) {
      return reply({
        handled: true,
        cwd: bound,
        baseCwd: base,
        usedWorktree: true,
        persistent: true,
        skipSnapshot: true,
        contextVars: { "design.hasVersions": true, "design.activeVersion": basename(bound) },
      });
    }
    return reply({ handled: false, skipSnapshot: true });
  }
  if (req.method === "workspace.diff") {
    const ws = req.params.workspaceDir;
    const target = req.params.targetDir;
    if (!ws || !target || ws === target) return reply({ handled: false });
    const a = readFileSync(join(target, "copy.md"), "utf8");
    const b = readFileSync(join(ws, "copy.md"), "utf8");
    if (a === b) return reply({ handled: true, summary: { workspacePath: ws, targetDir: target, isGitWorktree: true, canApply: false, canDiscard: false, files: [], totalAdditions: 0, totalDeletions: 0 } });
    return reply({
      handled: true,
      summary: {
        workspacePath: ws,
        targetDir: target,
        isGitWorktree: true,
        groupSummary: "设计稿 · 1 组",
        canApply: true,
        canDiscard: false,
        files: [{ path: "copy.md", groupLabel: "文案", status: "modified", additions: 1, deletions: 1, binary: false, diff: "-Old\\n+New" }],
        totalAdditions: 1,
        totalDeletions: 1,
      },
    });
  }
  if (req.method === "workspace.diffApply") {
    copyFileSync(join(req.params.workspaceDir, "copy.md"), join(req.params.targetDir, "copy.md"));
    return reply({ handled: true, result: { appliedFiles: ["copy.md"], targetDir: req.params.targetDir } });
  }
  reply({ handled: false });
});
`);

  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    await engine.plugins.importPlugin({ directoryPath: pluginDir });
    const org = engine.handle("organization_upsert", { name: "Brand Team", mission: "Design" });
    const project = engine.handle("project_upsert", { orgId: org.id, name: "Brand Launch", defaultCwd: designRoot });
    const channelId = store.workspace.listChannels()[0].id;
    const matter = store.background.createTask({
      orgId: org.id,
      requestId: "req-design-1",
      channelId,
      title: "发布文案评审",
      text: "更新首页口号",
      taskKind: "matter",
      projectId: project.id,
      workspaceMode: "isolated_dir",
    }, Date.now());

    // 1. onContext populates generic `plugin.*` context vars -> activates sidebar panel & templated static header badge
    const pre = await engine.handle("plugin_workspace_contributions", {
      taskId: matter.id,
      rootTaskId: matter.id,
      projectId: project.id,
    });
    assert.equal(pre.context.pluginContext?.["design.hasVersions"], true);
    assert.ok(pre.panels.some((p) => p.pluginSlug === "design-versions-demo" && p.panelId === "versions"));
    assert.ok(pre.badges.some((b) => b.label === "版本 · main" && b.action?.kind === "open_panel"));

    // 2. prepareExecutionWorkspace honors onResolve `skipSnapshot` and `persistentWorkspace` cleanly
    const prepRoot = await prepareExecutionWorkspace({
      stateDir: join(tmp, "st"),
      workspaceDir: join(tmp, "ws"),
      runId: "r-design-root",
      policy: "isolated_dir",
      baseCwd: designRoot,
      projectId: project.id,
      briefMarkdown: "review",
      attachments: [],
      runResolveHooks: (i) => engine.plugins.runWorkspaceResolveHooks(i),
    });
    assert.equal(prepRoot.cwd, designRoot);
    assert.equal(prepRoot.isolationWarning, undefined);
    await prepRoot.cleanup();

    const prepBound = await prepareExecutionWorkspace({
      stateDir: join(tmp, "st"),
      workspaceDir: join(tmp, "ws"),
      runId: "r-design-bound",
      policy: "isolated_dir",
      baseCwd: designRoot,
      boundWorkspacePath: draftVersion,
      projectId: project.id,
      briefMarkdown: "review",
      attachments: [],
      runResolveHooks: (i) => engine.plugins.runWorkspaceResolveHooks(i),
    });
    assert.equal(prepBound.cwd, draftVersion);
    assert.equal(prepBound.persistentWorkspace, true);
    await prepBound.cleanup();
    assert.equal(existsSync(join(draftVersion, "copy.md")), true, "Core must never delete persistent bound workspace");

    // 3. Bind Matter to v2-launch -> Diff SPI serves generic grouped diff & applies it cleanly!
    await engine.handle("matter_set_workspace_path", { taskId: matter.id, workspacePath: draftVersion });
    const post = await engine.handle("plugin_workspace_contributions", {
      taskId: matter.id,
      rootTaskId: matter.id,
      projectId: project.id,
    });
    assert.ok(post.badges.some((b) => b.label === "版本 · v2-launch"));

    const diff = await engine.handle("matter_workspace_diff", { taskId: matter.id });
    assert.equal(diff.groupSummary, "设计稿 · 1 组");
    assert.equal(diff.files[0].groupLabel, "文案");

    const applied = await engine.handle("matter_workspace_apply", { taskId: matter.id });
    assert.deepEqual(applied.appliedFiles, ["copy.md"]);
    assert.equal(readFileSync(join(designRoot, "copy.md"), "utf8"), "New launch tagline\n");
  } finally {
    engine.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Full SPI closed-loop with Keyline-Worktree-Env v0.4.0: multi-repo detection, custom sibling_dir layout, bindMatterWorkspace, live ports, and plugin Diff SPI", async (t) => {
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
      return Array.isArray(m.contributes?.workspaceDiff) && m.contributes.workspaceDiff.length > 0;
    } catch {
      return false;
    }
  });
  if (!pluginDir) {
    t.skip("Keyline-Worktree-Env v0.4.0 sibling checkout not found");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "kl-e2e-spi-wt-"));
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
    // Configure custom `sibling_dir` layout via Project Settings (proving plugin-owned layout customization!)
    engine.handle("plugin_project_settings_set", {
      projectId: project.id,
      pluginSlug: "keyline-worktree-env",
      sectionId: "worktree-env",
      values: { worktreeLayout: "sibling_dir", basePort: 19910 },
    });

    const defaultChannelId = store.workspace.listChannels()[0].id;
    const matterTask = store.background.createTask({
      orgId: org.id,
      requestId: "req-e2e-spi-1",
      channelId: defaultChannelId,
      title: "多仓个推需求",
      text: "跨仓库开发个推",
      taskKind: "matter",
      projectId: project.id,
      workspaceMode: "isolated_dir",
    }, Date.now());

    // 1. Before creating any worktree: onContext SPI populates pluginContext -> sidebar panel & clickable multi-repo badge appear!
    const preContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.equal(preContribs.context.pluginContext?.["worktree.isMultiRepo"], true);
    assert.equal(preContribs.context.pluginContext?.["worktree.repoCount"], 2);
    assert.ok(
      preContribs.panels.some((p) => p.pluginSlug === "keyline-worktree-env" && p.panelId === "worktrees" && p.slot === "conversation.sidebar"),
    );
    assert.ok(
      preContribs.badges.some((b) => b.pluginSlug === "keyline-worktree-env" && b.action?.kind === "open_panel" && b.action?.panelId === "worktrees"),
    );

    // 2. Create coordinated multi-repo worktree group via plugin_rpc (inherits Project Settings `sibling_dir`!)
    const created = await engine.handle("plugin_rpc", {
      pluginSlug: "keyline-worktree-env",
      rpcMethod: "worktree.createGroup",
      params: {
        rootDir: umbrellaDir,
        activeCwd: umbrellaDir,
        projectId: project.id,
        branchName: "feat/getui-spi",
        repoNames: ["web-client", "push-service"],
        baseBranch: "dev",
      },
    });
    assert.equal(created.ok, true);
    assert.equal(created.worktreeLayout, "sibling_dir");
    assert.ok(created.groupDir.includes("superun-worktrees"));
    assert.equal(existsSync(join(created.groupDir, "web-client", ".env")), true);
    assert.equal(existsSync(join(created.groupDir, "push-service", ".env")), true);

    // 3. Bind Matter workspace to the external sibling multi-repo worktree group
    await engine.handle("matter_set_workspace_path", {
      taskId: matterTask.id,
      workspacePath: created.groupDir,
    });

    const postContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: matterTask.id,
      rootTaskId: matterTask.id,
      projectId: project.id,
    });
    assert.equal(postContribs.context.usedWorktree, true);
    assert.equal(postContribs.context.pluginContext?.["worktree.group"], "getui-spi");
    assert.ok(postContribs.badges.some((b) => b.action?.kind === "open_panel" && b.label.includes("getui-spi")));
    assert.ok(postContribs.badges.some((b) => b.action?.kind === "open_browser"));

    // 4. Edit files across both sub-repos -> Diff / Apply / Discard all served cleanly through Diff SPI!
    writeFileSync(join(created.groupDir, "web-client", "main.ts"), "export const web = 2;\n");
    writeFileSync(join(created.groupDir, "push-service", "srv.ts"), "export const srv = 2;\n");
    const diff = await engine.handle("matter_workspace_diff", { taskId: matterTask.id });
    assert.equal(diff.isGitWorktree, true);
    assert.ok(diff.groupSummary?.includes("2"));
    assert.deepEqual(diff.files.map((f) => f.path).sort(), ["push-service/srv.ts", "web-client/main.ts"]);
    assert.equal(diff.files.find((f) => f.path === "web-client/main.ts")?.groupLabel, "web-client");

    const applied = await engine.handle("matter_workspace_apply", {
      taskId: matterTask.id,
      paths: ["web-client/main.ts"],
    });
    assert.deepEqual(applied.appliedFiles, ["web-client/main.ts"]);
    assert.equal(readFileSync(join(repoA, "main.ts"), "utf8"), "export const web = 2;\n");

    const discarded = await engine.handle("matter_workspace_discard", { taskId: matterTask.id });
    assert.equal(discarded.discarded, true);
    assert.equal(discarded.removedWorktree, false);
    assert.equal(existsSync(join(created.groupDir, "push-service")), true);

    // 5. Generic WorkspaceTaskActivity SPI collects run commands, touched paths, and referenced tokens
    //    and forwards them into `plugin_workspace_contributions` -> `workspace.onContext`!
    const activityMatter = store.background.createTask({
      orgId: org.id,
      requestId: "req-e2e-activity-1",
      channelId: defaultChannelId,
      title: "验证活动追踪",
      text: "请检查 `feat/auto-trace` 分支改动",
      taskKind: "matter",
      projectId: project.id,
      workspaceMode: "shared",
    }, Date.now());
    const autoWtDir = join(umbrellaDir, ".worktrees", "auto-trace", "web-client");
    mkdirSync(dirname(autoWtDir), { recursive: true });
    execFileSync("git", ["-C", repoA, "worktree", "add", "-b", "feat/auto-trace", autoWtDir, "dev"], { stdio: "ignore" });
    const run = store.begin(
      { requestId: "req-run-activity-1", channelId: defaultChannelId, text: "执行 worktree 创建" },
      "执行 worktree 创建",
      activityMatter.id,
    );
    store.toolStart(
      run.id,
      "tool-cmd-1",
      "Bash",
      "create worktree",
      JSON.stringify({ command: `git -C ${repoA} worktree add -b feat/auto-trace ${autoWtDir} dev` }),
    );
    store.toolStart(
      run.id,
      "tool-edit-1",
      "Edit",
      "edit file",
      JSON.stringify({ file_path: join(autoWtDir, "main.ts") }),
    );
    store.toolEnd(
      run.id,
      "tool-cmd-1",
      "Bash",
      undefined,
      "remote: View merge request: https://gitlab.example.com/team/web-client/-/merge_requests/42",
    );

    const activityContribs = await engine.handle("plugin_workspace_contributions", {
      taskId: activityMatter.id,
      rootTaskId: activityMatter.id,
      projectId: project.id,
    });
    assert.ok(activityContribs.context.activity, "WorkspaceContextSnapshot should expose generic activity");
    assert.ok(activityContribs.context.activity.commands.some((c) => c.includes("worktree add")));
    assert.ok(activityContribs.context.activity.touchedPaths.some((p) => p.includes("auto-trace")));
    assert.ok(activityContribs.context.activity.referencedTokens.includes("feat/auto-trace"));
    assert.ok(activityContribs.context.activity.urls?.includes("https://gitlab.example.com/team/web-client/-/merge_requests/42"));
    assert.equal(activityContribs.context.pluginContext?.["worktree.taskGroup"], "auto-trace");
    assert.ok(activityContribs.badges.some((b) => b.id === "worktree-task-detected" && b.label.includes("auto-trace")));
    assert.equal(
      activityContribs.badges.filter((b) => b.action?.kind === "open_panel" && b.action.panelId === "worktrees").length,
      1,
      "static fallback badge targeting the same worktrees panel must not duplicate dynamic worktree-task-detected badge",
    );
    assert.equal(
      activityContribs.badges.some((b) => b.id === "worktree-multirepo"),
      false,
      "worktree-multirepo fallback must be deduplicated when worktree-task-detected is active",
    );
  } finally {
    engine.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
