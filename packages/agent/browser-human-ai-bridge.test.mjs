import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import {
  buildDiagnosticsHookScript,
  buildExtractPageContextScript,
  buildReadDiagnosticsScript,
} from "./browser/page-scripts.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

describe("embedded browser human-AI bridge (context quote, diagnostics, watch page)", () => {
  it("builds valid diagnostics hook, read diagnostics, and page context scripts", () => {
    const hook = buildDiagnosticsHookScript();
    assert.match(hook, /__keylineDiag/);
    assert.match(hook, /console\.error/);
    assert.match(hook, /window\.fetch/);
    assert.match(hook, /XMLHttpRequest/);

    const read = buildReadDiagnosticsScript({ includeWarnings: true, limit: 20 });
    assert.match(read, /errorCount/);
    assert.match(read, /warnCount/);

    const extract = buildExtractPageContextScript({ maxTextChars: 2000 });
    assert.match(extract, /getSelection/);
    assert.match(extract, /mainText/);
  });

  it("reads page diagnostics and extracts structured markdown page context via ControlledBrowserManager", async () => {
    let hookInstalledCount = 0;
    const mockDriver = {
      createTab: async (_id, url) => ({ url, title: "Local App" }),
      navigate: async (_id, _a, url) => ({ url: url || "http://localhost:3000", title: "Local App" }),
      snapshot: async () => ({
        url: "http://localhost:3000/dashboard",
        title: "Local App",
        textExcerpt: "Dashboard summary",
        elements: [],
      }),
      click: async () => ({ ok: true, url: "http://localhost:3000", title: "Local App" }),
      type: async () => ({ ok: true, url: "http://localhost:3000", title: "Local App" }),
      scroll: async () => ({ scrollY: 0, scrollHeight: 1000 }),
      screenshot: async () => ({ base64: "", mimeType: "image/png" }),
      installDiagnosticsHook: async () => {
        hookInstalledCount += 1;
      },
      readDiagnostics: async () => ({
        url: "http://localhost:3000/dashboard",
        title: "Local App",
        hookInstalled: true,
        entries: [
          { kind: "console_error", message: "TypeError: Cannot read properties of undefined", at: 1 },
          { kind: "network_error", method: "GET", url: "/api/stats", status: 500, message: "GET /api/stats -> HTTP 500", at: 2 },
        ],
        errorCount: 2,
        warnCount: 0,
      }),
      extractPageContext: async () => ({
        url: "http://localhost:3000/dashboard",
        title: "Dashboard",
        selection: "Total Revenue: $12,400",
        headings: ["Overview"],
        mainText: "Full page text...",
        errorCount: 2,
      }),
      closeTab: async () => {},
      closeAllTabs: async () => {},
      revealTab: async () => {},
    };

    const mgr = new ControlledBrowserManager({ driver: mockDriver });
    const opened = await mgr.open({ url: "http://localhost:3000/dashboard", context: { actor: "human" } });
    await mgr.handleNativeEvent({ type: "meta", tabId: opened.tabId, isLoading: false, url: "http://localhost:3000/dashboard" });
    assert.equal(hookInstalledCount, 1);

    const diag = await mgr.getDiagnostics({ tabId: opened.tabId, context: { actor: "human" } });
    assert.equal(diag.errorCount, 2);
    assert.equal(diag.entries[1].status, 500);

    const ctx = await mgr.extractTabContext({ tabId: opened.tabId });
    assert.match(ctx.markdownSnippet, /\[网页引用：Dashboard\]\(http:\/\/localhost:3000\/dashboard\)/);
    assert.match(ctx.markdownSnippet, /Total Revenue/);
  });

  it("probes the webview only for toolbar quotes and preserves legacy page and selection requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-quote-page-"));
    const store = new AgentStore(dir);
    const url = "https://studio.example/work";
    const probes = [];
    const engine = new AgentEngine(store, async (method, args) => {
      if (method === "browser_tab_eval") {
        probes.push(args.tabId);
        return { result: JSON.stringify({ url, selection: "正文选段" }) };
      }
      return { url, title: "工作区" };
    }, () => {});
    try {
      const { tabId } = await engine.handle("browser_tab_create", { url, channelId: "chat" });
      const args = { tabId, url, scopeId: "channel:chat" };
      assert.equal((await engine.handle("browser_reference_create", args)).source, "page");
      const legacy = await engine.handle("browser_reference_create", { ...args, selection: "右键选文" });
      assert.equal(legacy.label, "右键选文");
      assert.deepEqual(probes, []);
      const ref = await engine.handle("browser_reference_create", { ...args, preferSelection: true });
      assert.equal(ref.source, "selection");
      assert.equal(ref.label, "正文选段");
      assert.deepEqual(probes, [tabId]);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates an onlyNotifyOnChange TaskSchedule via browser_watch_page RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-watch-page-"));
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "监控测试", activate: true });
      const sched = await engine.handle("browser_watch_page", {
        orgId: org.id,
        url: "https://example.com/pricing",
        title: "竞品定价页",
        cadence: "daily",
      });
      assert.equal(sched.onlyNotifyOnChange, true);
      assert.match(sched.title, /网页监控：竞品定价页/);
      assert.match(sched.text, /https:\/\/example\.com\/pricing/);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
