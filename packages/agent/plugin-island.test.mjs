import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  KeylinePluginRegistry,
  validateKeylinePluginManifest,
} from "./plugins/plugin-registry.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PARENT_WORKSPACE = resolve(REPO_ROOT, "..", "..", "..");

function resolveWorktreeIslandPluginDir() {
  const candidates = [
    resolve(REPO_ROOT, "..", "Keyline-Worktree-Env"),
    resolve(REPO_ROOT, "..", ".worktrees", "dev", "Keyline-Worktree-Env"),
    resolve(PARENT_WORKSPACE, ".worktrees", "dev", "Keyline-Worktree-Env"),
    resolve(PARENT_WORKSPACE, "Keyline-Worktree-Env"),
  ];
  for (const dir of candidates) {
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (Array.isArray(parsed?.contributes?.islandWidgets) && parsed.contributes.islandWidgets.length > 0) {
        return dir;
      }
    } catch {
      // Ignore unreadable sibling manifest
    }
  }
  return null;
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function baseManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: "plugin",
    slug: "island-demo",
    name: "灵动岛演示插件",
    shortName: "岛演示",
    version: "1.0.0",
    category: "效率",
    tagline: "演示灵动岛注册、状态更新与交互",
    runtime: {
      mode: "daemon",
      transport: "stdio",
      entry: "plugin.mjs",
      permissions: ["fs:data", "ui:webview"],
    },
    contributes: {
      islandWidgets: [
        {
          id: "status-card",
          title: "实时状态",
          description: "在灵动岛展示实时状态与快捷操作",
          icon: "spark",
          compact: { preferredSide: "right", kind: "metric" },
          expanded: {
            ui: "template",
            defaultSpan: "half",
            supportedSpans: ["half", "full"],
            height: "sm",
          },
          supportsAlerts: true,
          when: "always",
          priority: 60,
        },
        {
          id: "live-canvas",
          title: "微型画布",
          icon: "activity",
          expanded: {
            ui: "webview",
            entry: "ui/island.html",
            defaultSpan: "full",
            supportedSpans: ["full"],
            height: "md",
          },
          when: "when_active",
          priority: 40,
        },
      ],
    },
    i18n: {
      "en-US": {
        name: "Island Demo Plugin",
        shortName: "IslandDemo",
        islandWidgets: {
          "status-card": {
            title: "Live Status",
            description: "Shows live status and actions in Dynamic Island",
          },
        },
      },
    },
    ...overrides,
  };
}

test("validateKeylinePluginManifest validates islandWidgets rules strictly", () => {
  const valid = validateKeylinePluginManifest(baseManifest());
  assert.equal(valid.contributes.islandWidgets?.length, 2);
  assert.deepEqual(valid.contributes.islandWidgets?.[0]?.compact, {
    preferredSide: "right",
    kind: "metric",
  });
  assert.deepEqual(valid.contributes.islandWidgets?.[0]?.expanded?.supportedSpans, ["half", "full"]);

  // WebView island widget requires ui:webview permission
  assert.throws(
    () =>
      validateKeylinePluginManifest(
        baseManifest({
          runtime: {
            mode: "daemon",
            transport: "stdio",
            entry: "plugin.mjs",
            permissions: ["fs:data"],
          },
        }),
      ),
    /ui:webview/,
  );

  // Duplicate widget IDs rejected
  assert.throws(
    () =>
      validateKeylinePluginManifest(
        baseManifest({
          contributes: {
            islandWidgets: [
              { id: "dup", title: "A", compact: { kind: "dot" } },
              { id: "dup", title: "B", compact: { kind: "dot" } },
            ],
          },
        }),
      ),
    /重复/,
  );

  // Widget without compact/expanded/supportsAlerts rejected
  assert.throws(
    () =>
      validateKeylinePluginManifest(
        baseManifest({
          contributes: {
            islandWidgets: [{ id: "empty", title: "Empty" }],
          },
        }),
      ),
    /至少需声明/,
  );
});

test("KeylinePluginRegistry handles island refresh, actions, events, localization, webview HTML, and cleanup", async () => {
  const dataDir = makeTempDir("kl-island-data-");
  const pkgDir = makeTempDir("kl-island-pkg-");
  const events = [];

  try {
    mkdirSync(join(pkgDir, "ui"), { recursive: true });
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify(baseManifest(), null, 2));
    writeFileSync(
      join(pkgDir, "ui", "island.html"),
      "<!doctype html><html><head><title>Island</title></head><body><div id=\"app\">ok</div></body></html>",
    );
    writeFileSync(
      join(pkgDir, "plugin.mjs"),
      `
import { createInterface } from "node:readline";
let count = 2;
function send(frame) { process.stdout.write(JSON.stringify(frame) + "\\n"); }
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "plugin.initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    send({
      jsonrpc: "2.0",
      method: "plugin.event",
      params: {
        event: "island.state",
        payload: {
          widgetId: "status-card",
          active: true,
          compact: { kind: "metric", label: "服务", value: String(count), tone: "ok" },
          expanded: {
            ui: "template",
            payload: {
              template: "status-list",
              items: [{ id: "svc-1", title: "API Server", badge: ":5174", tone: "ok" }],
            },
          },
        },
      },
    });
    return;
  }
  if (msg.method === "island.refresh") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        state: {
          widgetId: "status-card",
          active: true,
          compact: { kind: "metric", label: "端口", value: String(count), tone: "accent" },
          expanded: {
            ui: "template",
            payload: {
              template: "metric-tiles",
              tiles: [{ id: "t1", label: "活跃端口", value: String(count), tone: "ok" }],
            },
          },
        },
      },
    });
    return;
  }
  if (msg.method === "island.action") {
    count += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        ok: true,
        state: {
          widgetId: "status-card",
          active: true,
          compact: { kind: "metric", label: "端口", value: String(count), tone: "ok" },
        },
        alert: {
          id: "port-bumped",
          title: "已刷新端口数",
          subtitle: "当前 " + count,
          tone: "ok",
        },
      },
    });
    return;
  }
  if (msg.method === "plugin.shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    process.exit(0);
  }
  send({ jsonrpc: "2.0", id: msg.id, result: null });
});
`,
    );

    const registry = new KeylinePluginRegistry({
      dataDir,
      disableSandbox: true,
      onEvent: (ev) => events.push(ev),
    });

    const preview = registry.inspectImport({ directoryPath: pkgDir });
    assert.equal(preview.contributionSummary.islandWidgets, 2);

    await registry.importPlugin({ directoryPath: pkgDir, enable: true });

    // Localization test
    registry.setLocale("en-US");
    const initialSnap = registry.listIslandWidgetsSnapshot();
    assert.equal(initialSnap.widgets.length, 2);
    assert.equal(initialSnap.widgets[0].title, "Live Status");

    // Refresh pulls state via island.refresh RPC
    const refreshed = await registry.refreshIslandWidgets();
    const statusWidget = refreshed.widgets.find((w) => w.widgetId === "status-card");
    assert.ok(statusWidget?.state?.active);
    assert.equal(statusWidget.state.compact?.value, "2");
    assert.equal(statusWidget.state.expanded?.ui, "template");

    // Action updates state + enqueues plugin alert
    const acted = await registry.invokeIslandWidgetAction("island-demo", "status-card", "island.action", { op: "bump" });
    assert.equal(acted.snapshot.widgets.find((w) => w.widgetId === "status-card")?.state?.compact?.value, "3");
    assert.equal(acted.snapshot.alerts.length, 1);
    assert.equal(acted.snapshot.alerts[0].title, "已刷新端口数");

    // WebView widget HTML injects bridge scoped to island:live-canvas
    const built = registry.buildPluginIslandWidgetHtml("island-demo", "live-canvas");
    assert.equal(built.height, "md");
    assert.match(built.html, /island:live-canvas/);
    assert.match(built.html, /window\.keylinePlugin/);

    // Disabling purges state & alerts
    await registry.togglePlugin("island-demo", false);
    const afterDisable = registry.listIslandWidgetsSnapshot();
    assert.equal(afterDisable.widgets.length, 0);
    assert.equal(afterDisable.alerts.length, 0);

    assert.ok(events.some((e) => e.event === "island.snapshot_changed"));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  }
});

test("End-to-end: real Keyline-Worktree-Env plugin registers worktree-status widget and responds to refresh/action", async (t) => {
  const worktreePluginDir = resolveWorktreeIslandPluginDir();
  if (!worktreePluginDir) {
    t.skip("Compatible sibling Keyline-Worktree-Env repo with islandWidgets not present");
    return;
  }
  const dataDir = makeTempDir("kl-island-wt-e2e-");
  const repoDir = makeTempDir("kl-island-wt-repo-");
  const wtDir = join(repoDir, "wt-demo");
  mkdirSync(wtDir, { recursive: true });
  const registry = new KeylinePluginRegistry({ dataDir, disableSandbox: true });
  try {
    const preview = registry.inspectImport({ directoryPath: worktreePluginDir });
    assert.ok((preview.contributionSummary.islandWidgets ?? 0) >= 1);
    await registry.importPlugin({ directoryPath: worktreePluginDir, enable: true });

    await registry.runWorkspacePrepareHooks({
      runId: "e2e-island-1",
      cwd: wtDir,
      baseCwd: repoDir,
      policy: "git_worktree",
      usedWorktree: true,
      backendId: "local",
      projectConfig: { enabled: true, copyEnvFiles: false, cloneDependencies: false, basePort: 16400, portNames: "PORT,API_PORT" },
    });

    const refreshed = await registry.refreshIslandWidgets({ pluginSlug: "keyline-worktree-env" });
    const wtWidget = refreshed.widgets.find((w) => w.key === "plugin:keyline-worktree-env:worktree-status");
    assert.ok(wtWidget, "worktree-status widget should be registered");
    assert.equal(wtWidget.state?.active, true);
    assert.equal(wtWidget.state?.compact?.value, "2");
    assert.equal(wtWidget.state?.expanded?.ui, "template");

    const acted = await registry.invokeIslandWidgetAction("keyline-worktree-env", "worktree-status", "island.action", { op: "refresh" });
    assert.equal(acted.snapshot.widgets.find((w) => w.widgetId === "worktree-status")?.state?.active, true);
    await registry.stopAll();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
