import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AsyncWakeupManager } from "./async-wakeup-manager.ts";
import { AgentEngine } from "./engine.ts";
import { FolderWatcherService } from "./folder-watcher.ts";
import { SignalFlowEngine } from "./signal-flow-engine.ts";
import { AgentStore } from "./store.ts";
import { SharedTriggerRuntime } from "./triggers/runtime.ts";
import { WebWatcherService } from "./web-watcher.ts";
import { collectWorkspaceBackupV2Entries } from "./workspace-backup-v2.ts";

test("Phase 4 convergence: FolderWatcher, SignalFlow, and AsyncWakeup share 1 OS fs.watch handle & 1 master periodic scheduler", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-phase4-shared-fs-"));
  const dataDir = join(root, "data");
  const watchDir = join(root, "inbox");
  mkdirSync(watchDir, { recursive: true });

  const store = new AgentStore(dataDir);
  const runtime = new SharedTriggerRuntime({ maxConcurrentProbes: 4 });
  const org = store.workspace.listOrganizations()[0]
    ?? store.workspace.upsertOrganization({ name: "Phase4测试空间", activate: true });
  const channelId = store.workspace.listChannels(false, org.id)[0]?.id ?? "channel:general";
  const partner = store.workspace.listAgents(org.id)[0]
    ?? store.workspace.upsertAgent({ orgId: org.id, name: "测试伙伴" });

  const folderWatcher = store.background.createWatcher({
    orgId: org.id,
    title: "共享目录监听",
    folderPath: watchDir,
    extensions: ["txt"],
    promptTemplate: "分析 {{fileName}}",
  }, Date.now());

  const folderSvc = new FolderWatcherService({
    triggerRuntime: runtime,
    listEnabled: () => store.background.listWatchers().filter((w) => w.enabled),
    isProcessed: (id, sig) => store.background.isWatcherFileProcessed(id, sig),
    markProcessed: (id, sig, name, inc) => store.background.markWatcherFileProcessed(id, sig, name, inc, Date.now()),
    onNewFile: () => {},
  });

  store.signalFlows.upsertFlow({
    orgId: org.id,
    title: "共享目录连线流",
    source: { kind: "folder", folderPath: watchDir, extensions: ["txt"] },
    target: { kind: "create_matter", promptTemplate: "处理文件" },
  });
  const signalEngine = new SignalFlowEngine({
    store: store.signalFlows,
    triggerRuntime: runtime,
    onDispatch: async () => ({ status: "completed" }),
  });

  const wakeupManager = new AsyncWakeupManager({
    store: store.asyncWakeups,
    triggerRuntime: runtime,
    onWakeup: () => {},
  });
  wakeupManager.create({
    kind: "file_event",
    label: "等待报告文件",
    channelId,
    agentId: partner.id,
    wakePrompt: "继续处理",
    config: { targetPath: watchDir, fileEventMode: "new_file", extensions: [".txt"] },
  });

  const webSvc = new WebWatcherService({
    store: store.webWatchers,
    triggerRuntime: runtime,
    onChanged: () => {},
    fetcher: async () => "<html><body>ok</body></html>",
  });

  t.after(() => {
    folderSvc.close();
    signalEngine.stop();
    wakeupManager.stop();
    webSvc.stop();
    runtime.stop();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  folderSvc.start();
  signalEngine.start();
  wakeupManager.start();
  webSvc.start();

  // All 3 file-watching subsystems watching the exact same directory share 1 OS handle!
  assert.equal(runtime.watchedDirectoryCount, 1, "FolderWatcher + SignalFlow + AsyncWakeup must share 1 fs.watch handle");
  // All 4 periodic subsystems share the single master periodic scheduler!
  const jobs = new Set(runtime.listPeriodicJobIds());
  assert.deepEqual(jobs, new Set(["folder_watchers", "signal_flows", "async_wakeups", "web_watchers"]));

  // Stopping one consumer keeps the shared directory handle alive for the remaining two
  folderSvc.close();
  assert.equal(runtime.watchedDirectoryCount, 1);
  assert.equal(runtime.listPeriodicJobIds().includes("folder_watchers"), false);

  signalEngine.stop();
  assert.equal(runtime.watchedDirectoryCount, 1);

  wakeupManager.stop();
  assert.equal(runtime.watchedDirectoryCount, 0, "OS handle must close once the final subscriber leaves");
});

test("Phase 4 convergence: WebWatcherService uses shared probe concurrency cap and fetchAndExtractWebContent", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-phase4-web-"));
  const store = new AgentStore(join(root, "data"));
  const runtime = new SharedTriggerRuntime({ maxConcurrentProbes: 1 });
  const changes = [];
  let pageBody = "<html><body><main>Version 1.0</main></body></html>";
  let releaseFirstFetch;
  const firstFetchGate = new Promise((r) => { releaseFirstFetch = r; });
  let slowMode = false;

  const svc = new WebWatcherService({
    store: store.webWatchers,
    triggerRuntime: runtime,
    onChanged: (watcher, diffSummary, excerpt) => {
      changes.push({ id: watcher.id, diffSummary, excerpt });
    },
    fetcher: async () => {
      if (slowMode) await firstFetchGate;
      return pageBody;
    },
  });

  t.after(() => {
    svc.stop();
    runtime.stop();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const w1 = store.webWatchers.upsert({
    title: "版本页 A",
    url: "https://example.test/a",
    selector: "main",
    extractMode: "text",
    intervalMinutes: 5,
  });
  const w2 = store.webWatchers.upsert({
    title: "版本页 B",
    url: "https://example.test/b",
    selector: "main",
    extractMode: "text",
    intervalMinutes: 5,
  });

  // 1. Seed baseline -> unchanged skip -> real diff change
  const r1 = await svc.pollNow(w1.id);
  assert.equal(r1.seeded, true);
  assert.equal(r1.changed, false);
  assert.equal(changes.length, 0);

  const r2 = await svc.pollNow(w1.id);
  assert.equal(r2.skippedUnchanged, true);
  assert.equal(r2.changed, false);

  pageBody = "<html><body><main>Version 2.0 Released</main></body></html>";
  const r3 = await svc.pollNow(w1.id);
  assert.equal(r3.changed, true);
  assert.equal(changes.length, 1);
  assert.match(changes[0].diffSummary, /Version 2\.0/);

  // 2. Shared concurrency gate (maxConcurrentProbes=1) blocks second watcher in tickDue while first is in-flight
  slowMode = true;
  const inflight = svc.pollNow(w1.id);
  assert.equal(runtime.isProbeInflight(`web_watcher:${w1.id}`), true);
  const duePolled = await svc.tickDue(Date.now() + 60 * 60_000);
  assert.equal(duePolled, 0, "global probe concurrency cap must throttle tickDue");

  // Duplicate pollNow on in-flight watcher returns skippedUnchanged immediately
  const dup = await svc.pollNow(w1.id);
  assert.equal(dup.skippedUnchanged, true);

  releaseFirstFetch();
  await inflight;
  assert.equal(runtime.activeProbeCount, 0);

  // 3. stop() removes periodic timer without preventing manual pollNow
  svc.start();
  assert.equal(runtime.listPeriodicJobIds().includes("web_watchers"), true);
  svc.stop();
  assert.equal(runtime.listPeriodicJobIds().includes("web_watchers"), false);
  slowMode = false;
  const afterStop = await svc.pollNow(w2.id);
  assert.equal(afterStop.seeded, true);
});

test("Phase 4 convergence: AgentEngine registers all 6 runtime loops on SharedTriggerRuntime and preserves schedules + v3 sync compatibility", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-phase4-engine-"));
  const dataDir = join(root, "data");
  const watchDir = join(root, "files");
  mkdirSync(watchDir, { recursive: true });
  writeFileSync(join(watchDir, "seed.txt"), "initial", "utf8");

  const store = new AgentStore(dataDir);
  const engine = new AgentEngine(
    store,
    async () => ({ ok: true }),
    () => {},
  );

  t.after(() => {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Allow startup setImmediate to register all shared periodic jobs
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));

  const diag = engine.triggerRuntime.getDiagnostics();
  assert.equal(diag.closed, false);
  for (const expectedJob of [
    "folder_watchers",
    "web_watchers",
    "signal_flows",
    "async_wakeups",
    "task_schedules",
    "plugin_background_runtimes",
  ]) {
    assert.ok(diag.periodicJobs.includes(expectedJob), `expected SharedTriggerRuntime to manage ${expectedJob}`);
  }

  // Create a due task_schedule and fire it deterministically through SharedTriggerRuntime's task_schedules job
  const now = Date.now();
  const org = store.workspace.listOrganizations()[0]
    ?? store.workspace.upsertOrganization({ name: "Phase4引擎空间", activate: true });
  const channelId = store.workspace.listChannels(false, org.id)[0]?.id ?? "channel:general";
  const schedule = store.background.createSchedule({
    requestId: "req:phase4-sched-1",
    orgId: org.id,
    channelId,
    title: "共享底座定时巡检",
    text: "检查今日指标",
    cadence: "daily",
    startsAt: now - 60_000,
    timeZone: "Asia/Shanghai",
  }, now - 120_000);

  const ran = await engine.triggerRuntime.tickPeriodicJobNow("task_schedules", now);
  assert.equal(ran, true);
  const history = store.scheduleHistory(schedule.id, 10);
  assert.equal(history.length, 1, "SharedTriggerRuntime task_schedules job must materialize due schedules");

  // Legacy tables remain intact for workspace backup / v3 sync compatibility
  store.background.createWatcher({
    orgId: org.id,
    title: "老表目录监听",
    folderPath: watchDir,
    extensions: ["txt"],
    promptTemplate: "总结",
  }, now);
  store.background.createGitHubWatcher({
    orgId: org.id,
    endpointId: "ep:gh-1",
    title: "老表 GitHub 监听",
    owner: "keyline",
    repo: "app",
    events: ["issues"],
    promptTemplate: "巡检",
  }, now);
  const backup = await collectWorkspaceBackupV2Entries(store, {});
  assert.ok(backup.manifest.counts.schedules >= 1);
  assert.ok(backup.manifest.counts.watchers >= 1);
  assert.ok(backup.manifest.counts.githubWatchers >= 1);

  // Micro-tool host API (`ctx.keyline.webWatchers.*`) backed by engine RPC stays intact
  const createdWeb = await engine.handle("web_watcher_create", {
    title: "主机接口兼容测试",
    url: "https://example.test/api-compat",
    intervalMinutes: 15,
  });
  const listedWeb = await engine.handle("web_watcher_list", {});
  assert.ok(Array.isArray(listedWeb) && listedWeb.some((w) => w.id === createdWeb.id));
  const toggledWeb = await engine.handle("web_watcher_set_enabled", { id: createdWeb.id, enabled: false });
  assert.equal(toggledWeb.enabled, false);

  // drainMode blocks task_schedules periodic materialization
  const schedule2 = store.background.createSchedule({
    requestId: "req:phase4-sched-drain",
    orgId: org.id,
    channelId,
    title: "排空期暂停定时巡检",
    text: "排空期间不新建",
    cadence: "daily",
    startsAt: now - 60_000,
    timeZone: "Asia/Shanghai",
  }, now - 120_000);
  engine.drainMode = true;
  await engine.triggerRuntime.tickPeriodicJobNow("task_schedules", now);
  assert.equal(store.scheduleHistory(schedule2.id, 10).length, 0, "drainMode must suppress periodic schedule materialization");
  engine.drainMode = false;

  engine.close();
  assert.equal(engine.triggerRuntime.isClosed, true);
  assert.equal(engine.triggerRuntime.periodicJobCount, 0);
  assert.equal(engine.triggerRuntime.watchedDirectoryCount, 0);
});

test("Phase 4 parity: WebWatcherService preserves HTTP 500 and custom fetcher error persistence through SharedTriggerRuntime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-phase4-web-err-"));
  const store = new AgentStore(join(root, "data"));
  const runtime = new SharedTriggerRuntime();

  const server = createServer((_req, res) => {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("upstream error");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/fail`;

  const realSvc = new WebWatcherService({
    store: store.webWatchers,
    triggerRuntime: runtime,
    onChanged: () => {},
  });
  const customErrSvc = new WebWatcherService({
    store: store.webWatchers,
    triggerRuntime: runtime,
    onChanged: () => {},
    fetcher: async () => { throw new Error("custom network timeout"); },
  });

  t.after(async () => {
    realSvc.stop();
    customErrSvc.stop();
    runtime.stop();
    store.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const wReal = store.webWatchers.upsert({ title: "HTTP500测试", url: baseUrl, intervalMinutes: 5 });
  await assert.rejects(() => realSvc.pollNow(wReal.id), /HTTP 500/);
  assert.equal(store.webWatchers.get(wReal.id).lastError, "HTTP 500");

  const wCustom = store.webWatchers.upsert({ title: "自定义Fetcher异常", url: "https://example.test/err", intervalMinutes: 5 });
  await assert.rejects(() => customErrSvc.pollNow(wCustom.id), /custom network timeout/);
  assert.equal(store.webWatchers.get(wCustom.id).lastError, "custom network timeout");
});
