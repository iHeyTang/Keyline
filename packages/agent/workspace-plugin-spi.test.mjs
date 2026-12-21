import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { prepareExecutionWorkspace } from "./workspace-isolation.ts";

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
  writeFileSync(join(pluginDir, "ui", "index.html"), `<html>
<head><link rel="stylesheet" href="panel.css"></head>
<body>Design Versions<script src="panel.js"></script></body>
</html>`);
  writeFileSync(join(pluginDir, "ui", "panel.css"), ".demo-panel { color: navy; }");
  writeFileSync(join(pluginDir, "ui", "panel.js"), 'console.log("demo-panel-ready");');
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
    const reviewedCopy = req.params.activity?.commands.includes("git status --short");
    return reply({
      usedWorktree: Boolean(cwd && base && cwd !== base),
      contextVars: { "design.hasVersions": hasVersions, "design.activeVersion": activeVersion },
      statusBadges: reviewedCopy ? [{
        id: "copy-reviewed", label: "Copy reviewed",
        action: { kind: "open_panel", pluginSlug: "design-versions-demo", panelId: "versions" },
      }] : [],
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
    const panel = engine.plugins.buildPluginPanelHtml("design-versions-demo", "versions").html;
    assert.match(panel, /window\.keylinePlugin/);
    assert.match(panel, /onShown/);
    assert.match(panel, /\.demo-panel \{ color: navy; \}/);
    assert.match(panel, /demo-panel-ready/);
    assert.doesNotMatch(panel, /<script[^>]*src=/i);
    assert.doesNotMatch(panel, /<link[^>]*rel=["']stylesheet["']/i);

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

    const run = store.begin(
      { requestId: "req-design-review", channelId, text: "Review the launch copy" },
      "Review the \u0060v2-launch\u0060 copy",
      matter.id,
    );
    store.toolStart(run.id, "review-status", "Bash", "Check workspace status", JSON.stringify({ command: "git status --short" }));
    store.toolStart(run.id, "review-copy", "Edit", "Review a file", JSON.stringify({ file_path: join(draftVersion, "copy.md") }));
    const reviewUrl = "https://example.test/reviews/launch";
    store.toolEnd(run.id, "review-status", "Bash", undefined, `Open review: ${reviewUrl}`);
    const reviewed = await engine.handle("plugin_workspace_contributions", {
      taskId: matter.id,
      rootTaskId: matter.id,
      projectId: project.id,
    });
    assert.ok(reviewed.context.activity.commands.includes("git status --short"));
    assert.ok(reviewed.context.activity.touchedPaths.includes(join(draftVersion, "copy.md")));
    assert.ok(reviewed.context.activity.referencedTokens.includes("v2-launch"));
    assert.ok(reviewed.context.activity.urls.includes(reviewUrl));
    const panelBadges = reviewed.badges.filter(b => b.action?.kind === "open_panel" && b.action.panelId === "versions");
    assert.deepEqual(panelBadges.map(b => b.id), ["copy-reviewed"]);
  } finally {
    engine.close();
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
