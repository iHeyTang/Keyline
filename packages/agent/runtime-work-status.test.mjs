import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("getRuntimeWorkStatus merges browser tabs, async commands, and subagents into owning matters", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-work-status-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = store.workspace.upsertOrganization({ name: "个人空间" });
  const provider = store.workspace.upsertProvider({
    id: "rt:test",
    name: "Codex",
    preset: "codex",
    kind: "cli_process",
    command: process.execPath,
    available: true,
  });
  const agent = store.workspace.upsertAgent({
    name: "幕僚长",
    orgId: org.id,
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
  });
  const channel = store.workspace.createChannel({
    orgId: org.id,
    title: "日常对话",
    kind: "direct",
  });

  const matterA = store.createBackgroundTask({
    orgId: org.id,
    title: "确认FDE欠费可用性及快捷入口",
    text: "确认 FDE 控制台与快捷入口状态",
    channelId: channel.id,
    requestId: "req-a",
    taskKind: "matter",
    ownerAgentId: agent.id,
    assigneeAgentId: agent.id,
    workspaceMode: "shared",
  });
  const matterB = store.createBackgroundTask({
    orgId: org.id,
    title: "核实苹果审核第三方AI数据声明",
    text: "核实苹果审核文档页面",
    channelId: channel.id,
    requestId: "req-b",
    taskKind: "matter",
    ownerAgentId: agent.id,
    assigneeAgentId: agent.id,
    workspaceMode: "shared",
  });

  // Simulate an active background run for matterA (broker-protected).
  engine.backgroundRuns.set("run-a", {
    id: "run-a",
    channelId: channel.id,
    backgroundTaskId: matterA.id,
    startedAt: Date.now() - 120_000,
    phase: "running",
    brokerProtected: true,
  });

  // Simulate an active async command belonging to matterA.
  engine.asyncCommands.listActiveSummaries = () => [
    {
      jobId: "cmd-1",
      label: "JDK8 编译 Center",
      command: "mvn package",
      cwd: dir,
      agentId: agent.id,
      channelId: channel.id,
      taskId: matterA.id,
      rootTaskId: matterA.id,
      startedAt: Date.now() - 30_000,
      timeoutSec: 600,
      logPath: `${dir}/cmd.log`,
      wakeOnComplete: true,
      elapsedMs: 30_000,
    },
  ];

  // Simulate 3 browser tabs:
  // 1) agent tab owned by matterA (should merge into matterA & drop brokerProtected)
  // 2) awaiting_human tab owned by matterB (no active LLM run, should still appear under matterB)
  // 3) orphan agent tab with no task/channel owner (should fall back to standalone browser item with tab title)
  engine.browser.getStatus = () => ({
    tabs: [
      {
        tabId: "tab-a",
        url: "https://console.example.com/fde",
        title: "FDE 控制台",
        isLoading: false,
        progress: 1,
        canGoBack: false,
        canGoForward: false,
        owner: { kind: "agent", rootTaskId: matterA.id, taskId: matterA.id, taskTitle: matterA.title },
        controlState: "agent",
        actions: [],
        createdAt: Date.now() - 40_000,
        updatedAt: Date.now() - 10_000,
        lastAgentActivityAt: Date.now() - 15_000,
      },
      {
        tabId: "tab-b",
        url: "https://developer.apple.com/app-store/review/guidelines/",
        title: "App Review Guidelines",
        isLoading: false,
        progress: 1,
        canGoBack: false,
        canGoForward: false,
        owner: { kind: "agent", rootTaskId: matterB.id, taskId: matterB.id, taskTitle: matterB.title },
        controlState: "awaiting_human",
        actions: [],
        createdAt: Date.now() - 50_000,
        updatedAt: Date.now() - 20_000,
      },
      {
        tabId: "tab-orphan",
        url: "https://docs.example.com",
        title: "独立文档预览",
        isLoading: false,
        progress: 1,
        canGoBack: false,
        canGoForward: false,
        owner: { kind: "agent" },
        controlState: "agent",
        actions: [],
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000,
      },
    ],
    activeTabId: "tab-a",
    overallState: "awaiting_human",
    awaitingTakeoverCount: 1,
    activeAgentTabCount: 2,
    updatedAt: Date.now(),
  });

  const status = engine.getRuntimeWorkStatus();
  assert.equal(status.busy, true);
  assert.equal(status.uiCoupledBusy, true);
  assert.equal(status.activeBrowserTabs, 2);
  assert.equal(status.awaitingBrowserTakeovers, 1);

  // Expect 3 items total: matterA (merged), matterB (browser takeover), tab-orphan (fallback).
  assert.equal(status.activeItems.length, 3);

  const itemA = status.activeItems.find((i) => i.kind === "matter" && i.id === matterA.id);
  assert.ok(itemA, "matterA should be present");
  assert.equal(itemA.title, matterA.title);
  assert.deepEqual(itemA.occupancies, ["async_command", "browser"]);
  assert.equal(itemA.brokerProtected, false, "browser occupancy should clear brokerProtected");

  const itemB = status.activeItems.find((i) => i.kind === "matter" && i.id === matterB.id);
  assert.ok(itemB, "matterB should be created from browser tab owner even without an active LLM run");
  assert.equal(itemB.title, matterB.title);
  assert.deepEqual(itemB.occupancies, ["browser_takeover"]);

  const orphan = status.activeItems.find((i) => i.kind === "browser");
  assert.ok(orphan, "unowned browser tab should fall back to standalone browser item");
  assert.equal(orphan.title, "独立文档预览");
  assert.deepEqual(orphan.occupancies, ["browser"]);
});

test("getRuntimeWorkStatus keeps foreground chat resources separate from matters sharing the same channelId", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-work-status-shared-ch-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = store.workspace.upsertOrganization({ name: "个人空间" });
  const provider = store.workspace.upsertProvider({
    id: "rt:test",
    name: "Codex",
    preset: "codex",
    kind: "cli_process",
    command: process.execPath,
    available: true,
  });
  const agent = store.workspace.upsertAgent({
    name: "幕僚长",
    orgId: org.id,
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
  });
  const channel = store.workspace.createChannel({
    orgId: org.id,
    title: "主对话",
    kind: "direct",
  });
  const matter = store.createBackgroundTask({
    orgId: org.id,
    title: "后台巡检任务",
    text: "巡检任务",
    channelId: channel.id,
    requestId: "req-m",
    taskKind: "matter",
    ownerAgentId: agent.id,
    assigneeAgentId: agent.id,
    workspaceMode: "shared",
  });

  engine.backgroundRuns.set("run-bg", {
    id: "run-bg",
    channelId: channel.id,
    backgroundTaskId: matter.id,
    startedAt: Date.now() - 60_000,
    phase: "running",
    brokerProtected: true,
  });

  // Foreground browser tab on the same channelId, without taskId/rootTaskId.
  engine.browser.getStatus = () => ({
    tabs: [
      {
        tabId: "tab-fg",
        url: "https://example.com",
        title: "前台网页",
        isLoading: false,
        progress: 1,
        canGoBack: false,
        canGoForward: false,
        owner: { kind: "agent", channelId: channel.id },
        controlState: "agent",
        actions: [],
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000,
      },
    ],
    activeTabId: "tab-fg",
    overallState: "agent",
    awaitingTakeoverCount: 0,
    activeAgentTabCount: 1,
    updatedAt: Date.now(),
  });

  const status = engine.getRuntimeWorkStatus();
  assert.equal(status.activeItems.length, 2);
  const matterItem = status.activeItems.find((i) => i.kind === "matter" && i.id === matter.id);
  const chatItem = status.activeItems.find((i) => i.kind === "foreground_chat");
  assert.ok(matterItem && chatItem, "both matter and foreground chat should be distinct");
  assert.equal(matterItem.occupancies, undefined, "matter must not absorb foreground chat browser tab");
  assert.equal(matterItem.brokerProtected, true, "matter brokerProtected must stay true");
  assert.deepEqual(chatItem.occupancies, ["browser"]);
  assert.equal(chatItem.title, "主对话");
});
