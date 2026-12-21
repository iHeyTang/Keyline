import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentStore } from "./store.ts";
import { watcherInput } from "./engine-helpers.ts";
import { FolderWatcherService, matchesWatcherFile, previewWatcherFiles } from "./folder-watcher.ts";

function fixture(t, fields = {}, isIgnored) {
  const root = mkdtempSync(join(tmpdir(), "kl-folder-rebind-"));
  const store = new AgentStore(join(root, "data"));
  const db = store.background;
  const dir = join(root, "inbox");
  mkdirSync(dir);
  const original = db.createWatcher({
    title: "整理素材", folderPath: dir, extensions: ["pdf"], promptTemplate: "提取要点", ...fields,
  }, Date.now());
  const id = original.id;
  const current = () => db.watcher(id);
  const delivered = [];
  const service = new FolderWatcherService({
    listEnabled: () => db.listWatchers().filter(w => w.enabled),
    isProcessed: (id, sig) => db.isWatcherFileProcessed(id, sig),
    markProcessed: (id, sig, path, increment) => db.markWatcherFileProcessed(id, sig, path, increment, Date.now()),
    isIgnored,
    onNewFile: file => delivered.push(file),
  });
  t.after(() => {
    service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const edit = patch => {
    db.updateWatcher(id, { ...current(), ...patch }, Date.now());
    service.sync();
  };
  const toggle = enabled => {
    db.setWatcherEnabled(id, enabled, Date.now());
    service.sync();
  };
  const scan = () => service.scanWatcherNow(id);
  return { db, dir, root, id, service, original, current, delivered, edit, toggle, scan };
}

test("preview and live events agree about exclusions, temporary files, nested folders and symlinks", t => {
  const { dir, root, current, service, delivered, scan } = fixture(t, {
    recursive: true, globPattern: "*.pdf,!exclude:*草稿*,!exclude:**/备份/**,!exclude:temp_*",
  });
  mkdirSync(join(dir, "项目", "备份"), { recursive: true });
  writeFileSync(join(root, "outside.pdf"), "private");
  symlinkSync(root, join(dir, "external"), "junction");
  for (const rel of ["项目/备份/原稿.pdf", "temp_2026.pdf", "a.txt", ".hidden.pdf", "项目/草稿.pdf", "空文件.pdf"]) {
    writeFileSync(join(dir, rel), rel === "空文件.pdf" ? "" : "data");
  }
  service.sync();
  writeFileSync(join(dir, "项目", "终稿.PDF"), "xyz");
  writeFileSync(join(dir, "temp_test.pdf"), "xyz");
  const before = current();
  const preview = previewWatcherFiles(before);
  assert.equal(preview.matched, 1);
  assert.equal(preview.limited, false);
  assert.deepEqual(preview.examples, ["项目/终稿.PDF"]);
  assert.deepEqual(current(), before);
  assert.deepEqual(delivered, []);
  assert.equal(scan(), 1);
  assert.equal(delivered[0].relativePath, preview.examples[0]);
  assert.equal(scan(), 0);
  const rule = { ...before, globPattern: "!exclude:**/备份/**" };
  assert.equal(matchesWatcherFile(rule, "2026/备份/a.pdf"), false);
  assert.equal(matchesWatcherFile(rule, "备份/a.pdf"), false);
  assert.equal(matchesWatcherFile(rule, "2026/a.pdf"), true);
  assert.equal(matchesWatcherFile(rule, "../2026/a.pdf"), false);
  assert.equal(matchesWatcherFile(rule, "node_modules/pkg/a.pdf"), false);
  assert.equal(matchesWatcherFile({ ...rule, recursive: false }, "2026/a.pdf"), false);
  assert.equal(matchesWatcherFile({ ...rule, globPattern: "!invoice-*.pdf" }, "!invoice-1.pdf"), true);
  assert.equal(matchesWatcherFile({ ...rule, globPattern: "!invoice-*.pdf" }, "invoice-1.pdf"), false);
  assert.throws(() => previewWatcherFiles({ ...before, folderPath: join(dir, "absent") }), /无法读取/);
});

test("changing directories cancels the previous watcher and delayed callbacks and seeds the replacement", async t => {
  const { root, dir, service, edit, current, delivered, scan } = fixture(t);
  const next = join(root, "new");
  mkdirSync(next);
  writeFileSync(join(next, "existing.pdf"), "already here");
  service.sync();
  writeFileSync(join(dir, "pending.pdf"), "being written");
  await delay(80);
  edit({ folderPath: next });
  writeFileSync(join(dir, "unexpected.pdf"), "another old directory event");
  assert.equal(scan(), 0);
  writeFileSync(join(next, "new.pdf"), "received after switching");
  await delay(1700);
  scan(); // Polling fallback on systems without native directory notifications.
  assert.deepEqual(delivered.map(file => file.filePath), [join(next, "new.pdf")]);
  assert.equal(current().triggerCount, 1);
  assert.equal(scan(), 0);
});

test("widening filters, restoring a narrower scope, and resuming never import pre-existing files", t => {
  const { dir, service, edit, toggle, current, delivered, scan } = fixture(t);
  mkdirSync(join(dir, "child"));
  writeFileSync(join(dir, "child", "old.pdf"), "old");
  writeFileSync(join(dir, "old.csv"), "old");
  service.sync();
  edit({ extensions: ["pdf", "csv"] });
  assert.equal(scan(), 0);
  writeFileSync(join(dir, "recent.csv"), "recent");
  assert.equal(scan(), 1);
  edit({ recursive: true });
  assert.equal(scan(), 0);
  writeFileSync(join(dir, "child", "recent.pdf"), "updated");
  assert.equal(scan(), 1);
  edit({ recursive: false, globPattern: "recent*.pdf" });
  writeFileSync(join(dir, "child", "skip.pdf"), "no longer recursive");
  writeFileSync(join(dir, "skip.pdf"), "temporarily excluded");
  assert.equal(scan(), 0);
  edit({ globPattern: "", recursive: true });
  assert.equal(scan(), 0);
  toggle(false);
  writeFileSync(join(dir, "paused.pdf"), "while paused");
  assert.equal(scan(), 0);
  toggle(true);
  assert.equal(scan(), 0);
  writeFileSync(join(dir, "paused.pdf"), "an actual change after resuming");
  edit({ title: "改名不影响监听" });
  assert.equal(scan(), 1);
  assert.equal(delivered.at(-1).watcher.title, "改名不影响监听");
  assert.deepEqual(delivered.map(file => file.relativePath), ["recent.csv", "child/recent.pdf", "paused.pdf"]);
  assert.equal(current().triggerCount, 3);
});

test("mounting a previously missing directory or replacing it at the same path creates a new baseline", t => {
  const { dir, root, edit, scan, delivered } = fixture(t);
  const next = join(root, "later");
  edit({ folderPath: next });
  assert.equal(scan(), 0);
  mkdirSync(next);
  writeFileSync(join(next, "before.pdf"), "existing");
  assert.equal(scan(), 0);
  writeFileSync(join(next, "new.pdf"), "one");
  assert.equal(scan(), 1);
  renameSync(next, join(dir, "previous"));
  mkdirSync(next);
  writeFileSync(join(next, "another.pdf"), "existing");
  assert.equal(scan(), 0);
  writeFileSync(join(next, "current.pdf"), "two");
  assert.equal(scan(), 1);
  assert.deepEqual(delivered.map(file => file.fileName), ["new.pdf", "current.pdf"]);
});

test("a baseline larger than the persistent ring does not restart a cycle of false triggers", t => {
  const { dir, service, current, scan } = fixture(t);
  for (let i = 0; i < 354; i++) writeFileSync(join(dir, i + ".pdf"), "original");
  service.sync();
  assert.equal(scan(), 0);
  assert.equal(scan(), 0);
  writeFileSync(join(dir, "11.pdf"), "revised");
  assert.equal(scan(), 1);
  assert.equal(scan(), 0);
  assert.equal(current().triggerCount, 1);
});

test("ignored objects advance only their observation baseline; unignore waits for a real subsequent change", t => {
  let ignore = true;
  const { dir, service, current, delivered, scan } = fixture(t, {}, file => ignore && file.relativePath === "ignored.pdf");
  service.sync();
  writeFileSync(join(dir, "ignored.pdf"), "first");
  assert.equal(scan(), 0);
  assert.equal(current().triggerCount, 0);
  assert.equal(current().lastFileName, undefined);
  writeFileSync(join(dir, "other.pdf"), "other");
  assert.equal(scan(), 1);
  ignore = false;
  assert.equal(scan(), 0);
  writeFileSync(join(dir, "ignored.pdf"), "next change");
  assert.equal(scan(), 1);
  assert.deepEqual(delivered.map(f => f.fileName), ["other.pdf", "ignored.pdf"]);
});

test("manual edits distinguish omitted and explicitly cleared settings; restore drops new bindings", t => {
  const optional = {
    globPattern: "*.pdf", toolId: "tool", toolGateMode: "on_non_empty", playbookId: "pb",
    notifyConnectorBindingId: "binding", notifyExternalChatId: "chat", targetAgentId: "partner",
  };
  const { db, id, dir, original, current } = fixture(t, { recursive: true });
  const args = { folderPath: dir, promptTemplate: "提取要点", title: "整理" };
  db.updateWatcher(id, watcherInput({ ...args, ...optional }), Date.now());
  db.updateWatcher(id, watcherInput({ ...args, title: "重命名" }), Date.now());
  for (const [key, value] of Object.entries(optional)) assert.equal(current()[key], value);
  assert.equal(current().recursive, true);
  assert.deepEqual(current().extensions, [".pdf"]);
  db.updateWatcher(id, watcherInput({ ...args, notifyConnectorBindingId: "other" }), Date.now());
  assert.equal(current().notifyExternalChatId, undefined);
  db.updateWatcher(id, watcherInput({
    ...args, toolId: "", playbookId: null, notifyConnectorBindingId: "", globPattern: "", targetAgentId: "",
  }), Date.now());
  for (const key of Object.keys(optional)) assert.equal(current()[key], undefined, key);
  db.updateWatcher(id, watcherInput({ ...args, ...optional }), Date.now());
  db.updateWatcher(id, original, Date.now(), { replaceConfig: true });
  for (const key of Object.keys(optional)) assert.equal(current()[key], undefined, key);
  assert.throws(() => watcherInput({ ...args, globPattern: "x".repeat(241) }), /不能超过/);
});
