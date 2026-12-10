import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { runMicroToolSandbox, testMicroToolDraft } from "./micro-tool-runner.ts";
import { draftVibeMicroTool, publishVibeMicroTool } from "./vibe-tool-builder.ts";
import { FolderWatcherService, matchesWatcherExtensions, shouldIgnoreWatchFileName } from "./folder-watcher.ts";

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
