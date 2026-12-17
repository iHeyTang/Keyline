import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { localizePluginManifest, normalizePluginLocale, sanitizePluginManifestI18n } from "./plugins/plugin-i18n.ts";
import { KeylinePluginRegistry } from "./plugins/plugin-registry.ts";

describe("agent/plugins/plugin-i18n", () => {
  it("normalizes locale strings cleanly", () => {
    assert.equal(normalizePluginLocale("en-US"), "en-US");
    assert.equal(normalizePluginLocale("en"), "en-US");
    assert.equal(normalizePluginLocale("zh-CN"), "zh-CN");
    assert.equal(normalizePluginLocale(undefined), "zh-CN");
  });

  it("sanitizes manifest i18n overlays and blocks prototype keys", () => {
    const raw = JSON.parse(
      '{"en-US":{"name":"Terminal","workspacePanels":{"terminal":{"title":"Terminal"}},"agentTools":{"terminal_list":{"description":"List panes"}},"__proto__":{"polluted":true}},"__proto__":{"name":"bad"}}',
    );
    const cleaned = sanitizePluginManifestI18n(raw);
    assert.ok(cleaned);
    assert.equal(cleaned["en-US"]?.name, "Terminal");
    assert.equal(cleaned["en-US"]?.workspacePanels?.terminal?.title, "Terminal");
    assert.equal(cleaned["en-US"]?.agentTools?.terminal_list?.description, "List panes");
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, "__proto__"), false);
  });

  it("localizes manifest metadata, panels, actions, project settings, agentTools, and connectors for en-US while preserving zh-CN", () => {
    const manifest = {
      schemaVersion: 1,
      kind: "plugin",
      slug: "keyline-terminal",
      name: "原生交互终端",
      shortName: "终端",
      version: "0.2.1",
      category: "研发增强",
      tagline: "原生 PTY 分屏终端",
      riskLevel: "elevated",
      riskNotice: "运行 PTY 守护进程",
      runtime: {
        mode: "daemon",
        transport: "stdio",
        entry: "plugin.mjs",
        permissions: ["ui:webview"],
      },
      contributes: {
        workspacePanels: [{ id: "terminal", title: "终端", slot: "conversation.bottom_drawer", ui: "webview", entry: "ui/index.html" }],
        contextActions: [{ id: "takeover", label: "在终端接管", slot: "async_command.actions" }],
        projectSettings: [{
          id: "env",
          title: "环境配置",
          description: "自动准备环境",
          fields: [{ key: "enabled", label: "启用", type: "boolean", defaultValue: true, help: "说明" }],
        }],
        agentTools: [{
          name: "terminal_list_panes",
          description: "列出当前终端窗格",
          riskLevel: "read",
          inputSchema: { type: "object", properties: {} },
        }],
      },
      i18n: {
        "en-US": {
          name: "Native Interactive Terminal",
          shortName: "Terminal",
          category: "Developer Tools",
          tagline: "Native POSIX PTY split terminal",
          riskNotice: "Runs a PTY daemon",
          workspacePanels: { terminal: { title: "Terminal" } },
          contextActions: { takeover: { label: "Take Over in Terminal" } },
          projectSettings: {
            env: {
              title: "Environment Setup",
              description: "Auto-prepare workspace",
              fields: { enabled: { label: "Enable", help: "Details" } },
            },
          },
          agentTools: {
            terminal_list_panes: { description: "List active terminal panes" },
          },
        },
      },
    };

    const zh = localizePluginManifest(manifest, "zh-CN");
    assert.equal(zh.name, "原生交互终端");
    assert.equal(zh.contributes.workspacePanels[0].title, "终端");
    assert.equal(zh.contributes.agentTools[0].description, "列出当前终端窗格");

    const en = localizePluginManifest(manifest, "en-US");
    assert.equal(en.name, "Native Interactive Terminal");
    assert.equal(en.shortName, "Terminal");
    assert.equal(en.category, "Developer Tools");
    assert.equal(en.contributes.workspacePanels[0].title, "Terminal");
    assert.equal(en.contributes.contextActions[0].label, "Take Over in Terminal");
    assert.equal(en.contributes.projectSettings[0].title, "Environment Setup");
    assert.equal(en.contributes.projectSettings[0].fields[0].label, "Enable");
    assert.equal(en.contributes.projectSettings[0].fields[0].help, "Details");
    assert.equal(en.contributes.agentTools[0].description, "List active terminal panes");
  });

  it("propagates live host locale switches to manifests, README selection, webview bridge, and running daemon processes", async () => {
    const root = mkdtempSync(join(tmpdir(), "keyline-plugin-i18n-"));
    const pkgDir = join(root, "pkg");
    const dataDir = join(root, "data");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(join(pkgDir, "ui"), { recursive: true });

      writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
        schemaVersion: 1,
        kind: "plugin",
        slug: "demo-i18n",
        name: "演示插件",
        shortName: "演示",
        version: "1.0.0",
        category: "研发增强",
        tagline: "中文简介",
        riskLevel: "standard",
        runtime: {
          mode: "daemon",
          transport: "stdio",
          entry: "plugin.mjs",
          permissions: ["ui:webview"],
        },
        contributes: {
          workspacePanels: [{
            id: "main",
            title: "演示面板",
            slot: "conversation.bottom_drawer",
            ui: "webview",
            entry: "ui/index.html",
          }],
        },
        i18n: {
          "en-US": {
            name: "Demo Plugin",
            shortName: "Demo",
            category: "Developer Tools",
            tagline: "English tagline",
            workspacePanels: { main: { title: "Demo Panel" } },
          },
        },
      }), "utf8");

      writeFileSync(join(pkgDir, "ui", "index.html"), "<!doctype html><html><head></head><body>ok</body></html>", "utf8");
      writeFileSync(join(pkgDir, "README.md"), "# 中文说明", "utf8");
      writeFileSync(join(pkgDir, "README.en.md"), "# English Guide", "utf8");
      writeFileSync(join(pkgDir, "plugin.mjs"), `
import { createInterface } from "node:readline";
let locale = process.env.KEYLINE_LOCALE || "zh-CN";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "plugin.initialize") {
    if (msg.params?.locale) locale = msg.params.locale;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, locale } }) + "\\n");
    return;
  }
  if (msg.method === "plugin.localeChanged") {
    if (msg.params?.locale) locale = msg.params.locale;
    return;
  }
  if (msg.method === "get_locale") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { locale } }) + "\\n");
    return;
  }
  if (msg.method === "plugin.shutdown") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    process.exit(0);
  }
});
`, "utf8");

      const events = [];
      const registry = new KeylinePluginRegistry({
        dataDir,
        disableSandbox: true,
        onEvent: (ev) => events.push(ev),
      });

      try {
        await registry.importPlugin({ directoryPath: pkgDir, enable: true });

        assert.equal(registry.getPlugin("demo-i18n")?.manifest.name, "演示插件");
        assert.equal(registry.readPluginReadme("demo-i18n").markdown, "# 中文说明");

        const initial = await registry.invokePluginRpc("demo-i18n", "get_locale");
        assert.equal(initial.locale, "zh-CN");

        const html = registry.buildPluginPanelHtml("demo-i18n", "main").html;
        assert.ok(html.includes("onLocale"));
        assert.ok(html.includes("getLocale"));

        registry.setLocale("en-US");
        assert.equal(registry.getPlugin("demo-i18n")?.manifest.name, "Demo Plugin");
        assert.equal(registry.getPlugin("demo-i18n")?.manifest.contributes.workspacePanels?.[0]?.title, "Demo Panel");
        assert.equal(registry.readPluginReadme("demo-i18n").markdown, "# English Guide");
        assert.ok(events.some((ev) => ev.pluginSlug === "__host__" && ev.event === "workspace.contextChanged" && ev.payload?.locale === "en-US"));

        // Allow stdin notification delivery to running plugin subprocess
        await new Promise((r) => setTimeout(r, 80));
        const switched = await registry.invokePluginRpc("demo-i18n", "get_locale");
        assert.equal(switched.locale, "en-US");

        registry.setLocale("zh-CN");
        await new Promise((r) => setTimeout(r, 80));
        const switchedBack = await registry.invokePluginRpc("demo-i18n", "get_locale");
        assert.equal(switchedBack.locale, "zh-CN");
      } finally {
        await registry.stopAll();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
