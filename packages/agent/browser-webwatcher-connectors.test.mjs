import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import {
  WebWatcherService,
  WebWatcherStore,
  computeWebDiffSummary,
  extractWebWatcherContent,
} from "./web-watcher.ts";
import {
  isAppleEcosystemSupported,
  createAppleCalendarEvent,
  createAppleReminder,
  searchAppleMail,
} from "./connectors/apple-ecosystem.ts";
import { DEFAULT_CONNECTOR_PLUGINS } from "./connectors/connector-manager.ts";

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("Browser Multi-Profile isolation & Action Recorder export to Playbook", async () => {
  const createdProfiles = [];
  const driver = {
    async createTab(tabId, url, opts) {
      createdProfiles.push({ tabId, url, profileId: opts?.profileId });
      return { tabId, url, title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: false };
    },
    async navigate(tabId, url) {
      return { tabId, url, title: "Updated", isLoading: false, progress: 1, canGoBack: true, canGoForward: false };
    },
    async goBack(tabId) {
      return { tabId, url: "https://example.com", title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: true };
    },
    async goForward(tabId) {
      return { tabId, url: "https://example.com/pricing", title: "Pricing", isLoading: false, progress: 1, canGoBack: true, canGoForward: false };
    },
    async reload(tabId) {
      return { tabId, url: "https://example.com", title: "Example", isLoading: false, progress: 1, canGoBack: false, canGoForward: false };
    },
    async closeTab() {},
    async closeAll() {},
    async setViewport() {},
    async evalScript() { return {}; },
    async captureScreenshot() { return { dataBase64: "", mime: "image/png", width: 100, height: 100 }; },
  };

  const mgr = new ControlledBrowserManager({
    driver,
    hostCall: async () => ({}),
  });

  const rec = mgr.startRecording({ title: "竞品价格巡检" });
  assert.equal(rec.active, true);

  const opened = await mgr.open({
    url: "https://example.com/pricing",
    profileId: "work-account",
    context: { actor: "agent", agentId: "agent-1", agentName: "调研伙伴" },
  });
  const snap1 = mgr.getSnapshot();
  assert.equal(snap1.tabs.find((t) => t.tabId === opened.tabId)?.profileId, "work-account");
  assert.equal(createdProfiles.length, 1);
  assert.equal(createdProfiles[0].profileId, "work-account");

  const openedEphemeral = await mgr.open({
    url: "https://example.com/docs",
    profileId: "ephemeral",
    newTab: true,
    context: { actor: "agent", agentId: "agent-1", agentName: "调研伙伴" },
  });
  const snap2 = mgr.getSnapshot();
  assert.equal(snap2.tabs.find((t) => t.tabId === openedEphemeral.tabId)?.profileId, "ephemeral");
  assert.equal(createdProfiles[1].profileId, "ephemeral");

  const stopped = mgr.stopRecording();
  assert.equal(stopped?.active, false);
  assert.ok((stopped?.steps.length ?? 0) >= 2);

  const exported = mgr.exportRecordedPlaybook();
  assert.equal(exported.title, "竞品价格巡检");
  assert.ok(exported.steps.length >= 2);
  assert.ok(exported.promptTemplate.includes("work-account"));
  assert.ok(exported.promptTemplate.includes("{{目标网址}}"));
  assert.ok(exported.recipeJson.includes("竞品价格巡检"));
});

test("WebWatcher: 0-Token extractor, baseline seeding, unchanged skip & change diff trigger", async () => {
  const htmlRes = extractWebWatcherContent(
    `<html><body><div id="price"><span>$19/mo</span></div><div class="noise">ignore</div></body></html>`,
    { selector: "#price", extractMode: "text" },
  );
  assert.equal(htmlRes.extracted, "$19/mo");
  assert.ok(htmlRes.hash.length === 40);

  const jsonRes = extractWebWatcherContent(
    JSON.stringify({ release: { latest: { tag: "v2.5.0" } } }),
    { selector: "release.latest.tag", extractMode: "json" },
  );
  assert.equal(jsonRes.extracted, '"v2.5.0"');

  const diff = computeWebDiffSummary("Line A\nPrice: $19", "Line A\nPrice: $29\nNew Plan");
  assert.ok(diff.includes("Price: $29"));
  assert.ok(diff.includes("Price: $19"));

  let pageBody = `<html><body><section id="changelog"><h2>v1.0</h2><p>Initial launch</p></section></body></html>`;
  const srv = await startHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(pageBody);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-webwatcher-"));
  const db = new DatabaseSync(path.join(tmpDir, "test.db"));
  try {
    const store = new WebWatcherStore(db);
    store.initialize();
    const triggered = [];
    const service = new WebWatcherService({
      store,
      onChanged: (watcher, diffSummary, excerpt) => {
        triggered.push({ id: watcher.id, diffSummary, excerpt });
      },
    });

    const watcher = store.upsert({
      title: "产品更新日志",
      url: `${srv.baseUrl}/changelog`,
      selector: "#changelog",
      extractMode: "text",
      intervalMinutes: 15,
    });
    assert.equal(store.list().length, 1);

    // 1st poll: seeds baseline without waking any LLM agent (0-Token)
    const first = await service.pollNow(watcher.id);
    assert.equal(first.seeded, true);
    assert.equal(first.changed, false);
    assert.equal(triggered.length, 0);

    // 2nd poll: unchanged content -> 0-Token skip
    const second = await service.pollNow(watcher.id);
    assert.equal(second.skippedUnchanged, true);
    assert.equal(second.changed, false);
    assert.equal(triggered.length, 0);

    // 3rd poll: content mutates -> wakes onChanged with diff
    pageBody = `<html><body><section id="changelog"><h2>v1.1</h2><p>Added WebWatcher 0-Token gate</p></section></body></html>`;
    const third = await service.pollNow(watcher.id);
    assert.equal(third.changed, true);
    assert.equal(third.skippedUnchanged, false);
    assert.equal(triggered.length, 1);
    assert.ok(triggered[0].diffSummary.includes("v1.1"));
    assert.equal(store.get(watcher.id).triggerCount, 1);

    assert.equal(store.delete(watcher.id).deleted, true);
    assert.equal(store.list().length, 0);
  } finally {
    db.close();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Connector registry registers the 6 core built-in platforms and leaves long-tail platforms for .kplugin plugins", () => {
  const byPlatform = new Map(DEFAULT_CONNECTOR_PLUGINS.map((p) => [p.platform, p]));
  for (const platform of ["github", "feishu", "wechat", "wecom", "dingtalk", "webhook"]) {
    const plugin = byPlatform.get(platform);
    assert.ok(plugin, `Expected core connector plugin for ${platform}`);
    assert.equal(plugin.platform, platform);
  }
  assert.equal(DEFAULT_CONNECTOR_PLUGINS.length, 6);
  for (const extracted of ["slack", "telegram", "email", "caldav", "notion", "linear", "reddit"]) {
    assert.equal(byPlatform.has(extracted), false, `${extracted} should be delivered via standalone .kplugin`);
  }
});

test("Apple Ecosystem validation checks (Calendar/Reminder/Mail)", async () => {
  assert.equal(isAppleEcosystemSupported(), process.platform === "darwin");
  assert.equal(typeof searchAppleMail, "function");
  await assert.rejects(() => createAppleCalendarEvent({ summary: "", startIso: "bad", endIso: "bad" }));
  await assert.rejects(() => createAppleReminder({ name: "" }));
  await assert.rejects(() => createAppleReminder({ name: "Test", dueIso: "not-a-date" }));
});
