import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import {
  exportMicroToolPackage,
  importMicroToolBundleJson,
  runMicroToolSandbox,
  testMicroToolDraft,
} from "./micro-tool-runner.ts";
import { draftVibeMicroTool, publishVibeMicroTool } from "./vibe-tool-builder.ts";
import {
  FolderWatcherService,
  matchesWatcherExtensions,
  matchesWatcherGlob,
  shouldIgnoreWatchFileName,
} from "./folder-watcher.ts";

const { buildWebhookPayload, signWebhookBody } = providerExports("webhook");

test("vibe micro-tool draft, publish, and sandbox execution round-trip", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-vibe-tool-test-"));
  try {
    const draft = await draftVibeMicroTool({
      brief: "帮我做一个把输入 JSON 美化或提取 keys 的本地小工具",
      titleHint: "JSON 小助手",
    });
    assert.equal(draft.usedAi, false);
    assert.ok(draft.slug.length > 0);
    assert.ok(draft.code.includes("export default"));

    const toolInput = publishVibeMicroTool({
      rootToolsDir: join(root, "micro-tools"),
      slug: draft.slug,
      title: draft.title,
      description: draft.description,
      inputSchema: draft.inputSchema,
      permissions: draft.permissions,
      code: draft.code,
      showInLauncher: true,
    });
    assert.equal(toolInput.sourceKind, "agent_authored");
    assert.ok(toolInput.packageDir);
    assert.equal(toolInput.showInLauncher, true);

    const store = new AgentStore(join(root, "data"));
    try {
      const saved = store.workspace.upsertTool(toolInput);
      const res = await runMicroToolSandbox(saved, { text: '{"b":2,"a":1}', mode: "keys" }, {});
      assert.deepEqual(res.output, { count: 2, keys: ["b", "a"] });
      assert.ok(Array.isArray(res.artifacts));
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vibe micro-tool sandbox enforces declared fs:read, blocks undeclared net:read, supports clipboard:write and draft test", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-vibe-perm-test-"));
  try {
    const sampleDir = mkdtempSync(join(root, "sample-folder-"));
    writeFileSync(join(sampleDir, "a.pdf"), "pdf1");
    writeFileSync(join(sampleDir, "b.pdf"), "pdf2");

    // 1. Declared fs:read allows reading user-passed directory path
    const folderDraft = await draftVibeMicroTool({
      brief: "扫描本地目录文件清单并汇总统计",
      titleHint: "目录扫描",
    });
    assert.ok(folderDraft.permissions.includes("fs:read"));
    const folderRes = await testMicroToolDraft({
      slug: folderDraft.slug,
      title: folderDraft.title,
      inputSchema: folderDraft.inputSchema,
      permissions: folderDraft.permissions,
      code: folderDraft.code,
      input: { folderPath: sampleDir, extension: ".pdf" },
    });
    assert.equal(folderRes.output.fileCount, 2);

    // 2. Undeclared net:read actively blocks globalThis.fetch
    await assert.rejects(
      () => testMicroToolDraft({
        slug: "net-blocked",
        title: "无网络权限测试",
        permissions: [],
        code: `export default async function run() { await fetch("https://example.com"); return { output: "ok" }; }`,
        input: {},
      }),
      /未声明 net:read 权限/,
    );

    // 3. Declared clipboard:write captures ctx.clipboard.writeText
    const clipRes = await testMicroToolDraft({
      slug: "clip-test",
      title: "剪贴板测试",
      permissions: ["clipboard:write"],
      code: `export default async function run(input, ctx) { await ctx.clipboard.writeText("copied:" + input.v); return { output: "done" }; }`,
      input: { v: "42" },
    });
    assert.equal(clipRes.clipboardText, "copied:42");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("schedules persist playbook, connector push, and change-detection fingerprint", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-schedule-v4-test-"));
  const store = new AgentStore(join(root, "data"));
  try {
    const created = store.createSchedule({
      requestId: "req-sched-v4-1",
      title: "每日竞品巡检",
      text: "巡检主要竞品更新日志",
      startsAt: Date.now() + 60_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
      playbookId: "qa:daily_brief",
      notifyConnectorBindingId: "binding:feishu-1",
      notifyExternalChatId: "oc_test_chat",
      onlyNotifyOnChange: true,
    });
    assert.equal(created.playbookId, "qa:daily_brief");
    assert.equal(created.notifyConnectorBindingId, "binding:feishu-1");
    assert.equal(created.notifyExternalChatId, "oc_test_chat");
    assert.equal(created.onlyNotifyOnChange, true);

    store.background.recordScheduleResultFingerprint(created.id, "hash-abc", false, 1000);
    let reloaded = store.background.schedule(created.id);
    assert.equal(reloaded.lastResultHash, "hash-abc");
    assert.equal(reloaded.lastSkippedUnchangedAt, undefined);

    store.background.recordScheduleResultFingerprint(created.id, "hash-abc", true, 2000);
    reloaded = store.background.schedule(created.id);
    assert.equal(reloaded.lastResultHash, "hash-abc");
    assert.equal(reloaded.lastSkippedUnchangedAt, 2000);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("folder watcher seeds existing files without triggering and fires once on new matching files", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-watcher-test-"));
  const watchDir = join(root, "inbox");
  const store = new AgentStore(join(root, "data"));
  try {
    writeFileSync(join(root, "placeholder.txt"), "x");
    const fs = { watchDir };
    // Create watched folder with a pre-existing PDF
    const existingDir = mkdtempSync(join(root, "watched-"));
    writeFileSync(join(existingDir, "old-invoice.pdf"), "old-content");

    assert.equal(shouldIgnoreWatchFileName(".DS_Store"), true);
    assert.equal(shouldIgnoreWatchFileName("report.crdownload"), true);
    assert.equal(shouldIgnoreWatchFileName("invoice.pdf"), false);
    assert.equal(matchesWatcherExtensions("invoice.PDF", [".pdf", "csv"]), true);
    assert.equal(matchesWatcherExtensions("photo.png", [".pdf", "csv"]), false);

    const watcher = store.background.createWatcher({
      title: "发票归档",
      folderPath: existingDir,
      extensions: [".pdf"],
      promptTemplate: "提取金额和开票日期",
    }, Date.now());
    assert.equal(watcher.triggerCount, 0);

    const triggered = [];
    const svc = new FolderWatcherService({
      listEnabled: () => store.background.listWatchers().filter((w) => w.enabled),
      isProcessed: (id, sig) => store.background.isWatcherFileProcessed(id, sig),
      markProcessed: (id, sig, name, inc) => store.background.markWatcherFileProcessed(id, sig, name, inc, Date.now()),
      onNewFile: (ev) => triggered.push(ev),
    });
    try {
      // sync() seeds old-invoice.pdf without firing
      svc.sync();
      assert.equal(triggered.length, 0);

      // Non-matching file is ignored
      writeFileSync(join(existingDir, "notes.txt"), "hello");
      assert.equal(svc.scanWatcherNow(watcher.id), 0);
      assert.equal(triggered.length, 0);

      // New matching PDF triggers exactly once
      writeFileSync(join(existingDir, "new-invoice.pdf"), "new-invoice-content");
      assert.equal(svc.scanWatcherNow(watcher.id), 1);
      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].fileName, "new-invoice.pdf");

      // Re-scanning the same unchanged file does not duplicate
      assert.equal(svc.scanWatcherNow(watcher.id), 0);
      assert.equal(triggered.length, 1);

      const updated = store.background.watcher(watcher.id);
      assert.equal(updated.triggerCount, 1);
      assert.equal(updated.lastFileName, "new-invoice.pdf");
    } finally {
      svc.close();
      void fs;
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("folder watcher supports recursive subdirectories, glob patterns, and ignores node_modules/.git", () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-watcher-recursive-"));
  const store = new AgentStore(join(root, "data"));
  try {
    const watchDir = join(root, "docs");
    mkdirSync(join(watchDir, "2026", "q1"), { recursive: true });
    mkdirSync(join(watchDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(watchDir, "2026", "q1", "seed-invoice.pdf"), "seed");

    assert.equal(matchesWatcherGlob("2026/q1/invoice-01.pdf", "invoice-01.pdf", "invoice-*.pdf"), true);
    assert.equal(matchesWatcherGlob("2026/q1/notes.pdf", "notes.pdf", "invoice-*.pdf"), false);
    assert.equal(matchesWatcherGlob("2026/q1/report.csv", "report.csv", "**/q1/*.csv"), true);

    const watcher = store.background.createWatcher({
      title: "递归发票监听",
      folderPath: watchDir,
      extensions: [".pdf"],
      recursive: true,
      globPattern: "invoice-*.pdf",
      promptTemplate: "",
    }, Date.now());
    assert.equal(watcher.recursive, true);
    assert.equal(watcher.globPattern, "invoice-*.pdf");

    const triggered = [];
    const svc = new FolderWatcherService({
      listEnabled: () => store.background.listWatchers().filter((w) => w.enabled),
      isProcessed: (id, sig) => store.background.isWatcherFileProcessed(id, sig),
      markProcessed: (id, sig, name, inc) => store.background.markWatcherFileProcessed(id, sig, name, inc, Date.now()),
      onNewFile: (ev) => triggered.push(ev),
    });
    try {
      svc.sync();
      assert.equal(triggered.length, 0);

      // Ignored: inside node_modules
      writeFileSync(join(watchDir, "node_modules", "pkg", "invoice-99.pdf"), "ignore-me");
      // Ignored: fails glob
      writeFileSync(join(watchDir, "2026", "q1", "receipt-01.pdf"), "ignore-me");
      // Matched: nested subdir + matching glob
      writeFileSync(join(watchDir, "2026", "q1", "invoice-02.pdf"), "real-invoice");

      assert.equal(svc.scanWatcherNow(watcher.id), 1);
      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].fileName, "invoice-02.pdf");
      assert.equal(triggered[0].relativePath, "2026/q1/invoice-02.pdf");
    } finally {
      svc.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ktool bundle export/import round-trip and pure 0-token schedule execution work without any AI provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-ktool-zero-token-"));
  const store = new AgentStore(join(root, "data"));
  const engine = new AgentEngine(store, async () => null, () => {});
  try {
    const published = await engine.handle("micro_tool_publish", {
      slug: "daily-counter",
      title: "零 Token 计数器",
      description: "测试 0-Token 导出导入与定时执行",
      permissions: [],
      inputSchema: { type: "object", properties: { label: { type: "string" } } },
      code: `export default async function run(input) {
        return { output: { summary: "0-TOKEN-OK:" + (input.label || "default"), __html: "<h1>OK</h1>" } };
      }`,
      showInLauncher: true,
    });

    // Export & import via .ktool ZIP v2 archive
    const exported = exportMicroToolPackage(published);
    assert.equal(exported.filename, "daily-counter.ktool");
    assert.equal(exported.format, "keyline.ktool.v2");
    assert.ok(exported.archiveBuffer.length > 0);
    // Backward-compatible legacy v1 JSON import still works
    const legacyV1Json = JSON.stringify({
      format: "keyline.ktool.v1",
      exportedAt: new Date().toISOString(),
      manifest: { ...exported.manifest, slug: "daily-counter-copy", id: "tool:daily-counter-copy" },
      files: {
        "command.mjs": `export default async function run(input) { return { output: { copy: input.label || "ok" } }; }`,
      },
    });
    const importedInput = importMicroToolBundleJson(legacyV1Json, join(root, "imported-tools"));
    assert.equal(importedInput.slug, "daily-counter-copy");

    // tool_run returns sandboxed viewHtml from output.__html
    const ran = await engine.handle("tool_run", { toolId: published.id, input: { label: "ping" }, actor: "human" });
    assert.equal(ran.viewHtml, "<h1>OK</h1>");

    // Pure 0-token schedule (empty text, toolId bound, no external AI provider needed)
    const sched = await engine.handle("schedule_create", {
      requestId: "req-zero-token-sched",
      title: "零 Token 定时检查",
      text: "",
      toolId: published.id,
      toolInputJson: JSON.stringify({ label: "cron-job" }),
      startsAt: Date.now() + 60_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
    });
    assert.equal(sched.toolId, published.id);

    const spawned = await engine.handle("schedule_run_now", { scheduleId: sched.id });
    // Wait briefly for async 0-token tool execution to complete
    for (let i = 0; i < 40; i += 1) {
      const current = store.background.task(spawned.id);
      if (current.status === "completed" || current.status === "failed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const finished = store.background.task(spawned.id);
    assert.equal(finished.status, "completed");
    assert.ok(finished.bossSummary?.includes("0-TOKEN-OK:cron-job"));
  } finally {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("webhook connector builds platform payloads and valid HMAC-SHA256 signatures", () => {
  const generic = buildWebhookPayload("generic", { externalChatId: "webhook:default" }, {
    title: "日报",
    text: "一切正常",
    format: "markdown",
  });
  assert.equal(generic.event, "keyline.message");
  assert.equal(generic.title, "日报");
  assert.equal(generic.text, "一切正常");

  const slack = buildWebhookPayload("slack", { externalChatId: "webhook:default" }, { title: "日报", text: "OK" });
  assert.equal(slack.text, "*日报*\nOK");

  const discord = buildWebhookPayload("discord", { externalChatId: "webhook:default" }, { title: "日报", text: "OK" });
  assert.equal(discord.content, "**日报**\nOK");

  const wecom = buildWebhookPayload("wecom", { externalChatId: "webhook:default" }, { title: "日报", text: "OK" });
  assert.equal(wecom.msgtype, "markdown");
  assert.equal(wecom.markdown.content, "### 日报\nOK");

  const sig = signWebhookBody('{"hello":"world"}', "top-secret");
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(sig, signWebhookBody('{"hello":"world"}', "top-secret"));
});
