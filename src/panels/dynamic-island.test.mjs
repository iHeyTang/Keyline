import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  ISLAND_BUILTIN_KEYS,
  ISLAND_STAGE_MARGIN_X,
  adaptPluginIslandWidget,
  buildBuiltinIslandWidgets,
  convertPluginAlertToIslandAlert,
  convertSystemNotificationToIslandAlert,
  defaultDynamicIslandLayout,
  reconcileIslandLayout,
  reorderIslandWidgets,
  resolveCompactPresentation,
  resolveIslandBarHeight,
  resolveIslandStageGeometry,
  resolveIslandWindowSize,
  summarizeRuntimeQuotaRings,
  toggleCompactWingPin,
} from "./dynamic-island-model.ts";

test("reconcileIslandLayout preserves user order/spans/visibility and inserts new plugins before quick actions", () => {
  const builtins = buildBuiltinIslandWidgets({ liveProgressCount: 1, urgentCount: 0 });
  const pluginWidget = adaptPluginIslandWidget({
    key: "plugin:keyline-worktree-env:worktree-status",
    pluginSlug: "keyline-worktree-env",
    pluginName: "Worktree",
    widgetId: "worktree-status",
    title: "Worktree 与端口",
    compact: { preferredSide: "right", kind: "metric" },
    expanded: {
      ui: "template",
      defaultSpan: "half",
      supportedSpans: ["half", "full"],
      height: "sm",
    },
    supportsAlerts: true,
    when: "always",
    priority: 80,
    running: true,
    state: {
      pluginSlug: "keyline-worktree-env",
      widgetId: "worktree-status",
      active: true,
      updatedAt: Date.now(),
      compact: { kind: "metric", label: "端口", value: "3", tone: "ok" },
    },
  });

  const { config, items } = reconcileIslandLayout(defaultDynamicIslandLayout(), [...builtins, pluginWidget], false);
  assert.deepEqual(config.order, [
    ISLAND_BUILTIN_KEYS.runtimeQuotas,
    ISLAND_BUILTIN_KEYS.partnerActivity,
    "plugin:keyline-worktree-env:worktree-status",
    ISLAND_BUILTIN_KEYS.quickActions,
  ]);
  const pluginItem = items.find((i) => i.widget.key === pluginWidget.key);
  assert.equal(pluginItem?.span, "half");
  assert.equal(pluginItem?.visibleInExpanded, true);

  // User switches span to full and marks onlyWhenActive
  const updatedConfig = {
    ...config,
    spans: { ...config.spans, [pluginWidget.key]: "full" },
    onlyWhenActive: [pluginWidget.key],
  };
  const inactivePlugin = { ...pluginWidget, active: false };
  const reconciledNormal = reconcileIslandLayout(updatedConfig, [...builtins, inactivePlugin], false);
  assert.equal(reconciledNormal.items.find((i) => i.widget.key === pluginWidget.key)?.span, "full");
  assert.equal(reconciledNormal.items.find((i) => i.widget.key === pluginWidget.key)?.visibleInExpanded, false);

  // In edit mode, inactive onlyWhenActive widgets stay visible so users can reorder/toggle them
  const reconciledEdit = reconcileIslandLayout(updatedConfig, [...builtins, inactivePlugin], true);
  assert.equal(reconciledEdit.items.find((i) => i.widget.key === pluginWidget.key)?.visibleInExpanded, true);
});

test("reorderIslandWidgets and toggleCompactWingPin maintain valid order and 2-slot wing quotas", () => {
  const reordered = reorderIslandWidgets(["a", "b", "c", "d"], "d", "b");
  assert.deepEqual(reordered, ["a", "d", "b", "c"]);

  let cfg = defaultDynamicIslandLayout();
  cfg = toggleCompactWingPin(cfg, "plugin:p1:w1", "right");
  assert.deepEqual(cfg.compactRight, [ISLAND_BUILTIN_KEYS.runtimeQuotas, "plugin:p1:w1"]);

  // Adding a 3rd item to right wing evicts oldest to respect 2-slot cap
  cfg = toggleCompactWingPin(cfg, "plugin:p2:w2", "right");
  assert.deepEqual(cfg.compactRight, ["plugin:p1:w1", "plugin:p2:w2"]);

  // Moving p1 to left removes it from right
  cfg = toggleCompactWingPin(cfg, "plugin:p1:w1", "left");
  assert.deepEqual(cfg.compactRight, ["plugin:p2:w2"]);
  assert.deepEqual(cfg.compactLeft, [ISLAND_BUILTIN_KEYS.partnerActivity, "plugin:p1:w1"]);
});

test("resolveCompactPresentation respects wing slots, active plugin preemption, and alert priority", () => {
  const builtins = buildBuiltinIslandWidgets({ liveProgressCount: 0, urgentCount: 0 });
  const pluginWidget = adaptPluginIslandWidget({
    key: "plugin:worktree:status",
    pluginSlug: "worktree",
    pluginName: "Worktree",
    widgetId: "status",
    title: "Worktree",
    compact: { preferredSide: "right", kind: "metric" },
    expanded: { ui: "template", defaultSpan: "half", supportedSpans: ["half"], height: "sm" },
    supportsAlerts: true,
    when: "always",
    priority: 80,
    running: true,
    state: {
      pluginSlug: "worktree",
      widgetId: "status",
      active: true,
      updatedAt: Date.now(),
      compact: { kind: "metric", label: "WT", value: "2", tone: "ok" },
    },
  });

  const pluginAlert = convertPluginAlertToIslandAlert({
    id: "wt-ready",
    pluginSlug: "worktree",
    widgetId: "status",
    title: "Worktree 端口已分配",
    tone: "ok",
    priority: 600,
    createdAt: 1000,
  });
  const approvalAlert = convertSystemNotificationToIslandAlert({
    id: "live-approval:ap_1",
    title: "需要拍板审批",
    body: "执行 rm -rf 需确认",
    tone: "warn",
    kind: "approval",
    approvalId: "ap_1",
    createdAt: 900,
  });

  const presentation = resolveCompactPresentation(
    defaultDynamicIslandLayout(),
    [...builtins, pluginWidget],
    [pluginAlert, approvalAlert],
  );
  // Active plugin preempts second right slot automatically
  assert.equal(presentation.right.length, 2);
  assert.equal(presentation.right[1]?.key, "plugin:worktree:status");
  assert.equal(presentation.right[1]?.preempted, true);
  // Approval alert outranks plugin alert
  assert.equal(presentation.peekAlert?.approvalId, "ap_1");
  assert.equal(presentation.overflowAlertCount, 1);
});

test("summarizeRuntimeQuotaRings ranks live percentage windows and formats BYOK/plan badges", () => {
  const providers = [
    { id: "p-agy", name: "Antigravity", shortName: "AGY", preset: "agy", kind: "cli_process", command: "agy", enabled: true, available: true },
    { id: "p-codex", name: "Codex", shortName: "Codex", preset: "codex", kind: "cli_process", command: "codex", enabled: true, available: true },
    { id: "p-hermes", name: "Hermes", shortName: "Hermes", preset: "hermes", kind: "cli_process", command: "hermes", enabled: true, available: true },
  ];
  const quotas = [
    {
      providerId: "p-agy",
      windows: [{ label: "5h", remainingPercent: 77, status: "ok" }],
    },
    {
      providerId: "p-codex",
      windows: [{ label: "5h", remainingPercent: 0, status: "limit_reached" }],
    },
    {
      providerId: "p-hermes",
      billingMode: "api_key",
      windows: [],
    },
  ];

  const rings = summarizeRuntimeQuotaRings(providers, quotas, 6);
  assert.equal(rings.length, 3);
  assert.equal(rings[0]?.shortName, "AGY");
  assert.equal(rings[0]?.percent, 77);
  assert.equal(rings[0]?.tone, "ok");
  assert.equal(rings[1]?.shortName, "Codex");
  assert.equal(rings[1]?.percent, 0);
  assert.equal(rings[1]?.tone, "danger");
  assert.equal(rings[2]?.shortName, "Hermes");
  assert.equal(rings[2]?.valueText, "BYOK");
});

test("resolveIslandStageGeometry keeps fixed stage dimensions across modes, matches exact status bar height, and leaves unclipped shadow room", () => {
  const nonNotched = {
    hasNotch: false,
    notchWidth: 0,
    notchHeight: 25,
    menuBarHeight: 25,
    screenWidth: 1920,
    screenHeight: 1080,
    scale: 2,
  };
  assert.equal(resolveIslandBarHeight(nonNotched), 25);

  const collapsedNonNotch = resolveIslandStageGeometry({
    mode: "collapsed",
    metrics: nonNotched,
    expandedWidth: 520,
    expandedContentHeight: 280,
    leftIndicatorCount: 1,
    rightIndicatorCount: 1,
  });
  const expandedNonNotch = resolveIslandStageGeometry({
    mode: "expanded",
    metrics: nonNotched,
    expandedWidth: 520,
    expandedContentHeight: 280,
    leftIndicatorCount: 1,
    rightIndicatorCount: 1,
  });

  // Stage window stays fixed size across collapse/expand so NSWindow NEVER resizes during animation!
  assert.equal(collapsedNonNotch.stageWidth, expandedNonNotch.stageWidth);
  assert.equal(collapsedNonNotch.stageHeight, expandedNonNotch.stageHeight);
  assert.equal(collapsedNonNotch.stageWidth, 520 + ISLAND_STAGE_MARGIN_X * 2);

  // Collapsed height matches exact macOS status bar height (25px) and hitRect only covers the top bar
  assert.equal(collapsedNonNotch.shellHeight, 25);
  assert.equal(collapsedNonNotch.hitRect.height, 25);
  assert.equal(collapsedNonNotch.hitRect.y, 0);

  // Expanded height leaves >= 76px bottom margin in stage for unclipped shadow
  assert.equal(expandedNonNotch.shellWidth, 520);
  assert.equal(expandedNonNotch.shellHeight, 280);
  assert.ok(expandedNonNotch.stageHeight - expandedNonNotch.shellHeight >= 76);

  // Notched MacBook Pro
  const notched = {
    hasNotch: true,
    notchWidth: 196,
    notchHeight: 37,
    menuBarHeight: 37,
    screenWidth: 1512,
    screenHeight: 982,
    scale: 2,
  };
  const collapsedNotch = resolveIslandWindowSize({
    mode: "collapsed",
    metrics: notched,
    expandedWidth: 520,
    expandedContentHeight: 300,
    leftIndicatorCount: 1,
    rightIndicatorCount: 1,
  });
  assert.ok(collapsedNotch.width >= 310);
  assert.equal(collapsedNotch.height, 37);
});

test("DynamicIslandWindow and CSS support passive hover without window focus and expose direct settings entry", () => {
  const tsx = fs.readFileSync(new URL("./DynamicIslandWindow.tsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("./dynamic-island.css", import.meta.url), "utf8");

  assert.match(tsx, /"dynamic-island-pointer"/);
  assert.match(tsx, /"dynamic_island_set_pointer_cursor"/);
  assert.match(tsx, /data-passive-hover/);
  assert.match(tsx, /settingsPage:\s*"dynamic-island"/);
  assert.doesNotMatch(tsx, /section:\s*"partners"/);

  // Every :hover rule in dynamic-island.css must also respond to [data-passive-hover="true"]
  const bareHoverMatches = [...css.matchAll(/:hover\b/g)].filter((m) => {
    const idx = m.index ?? 0;
    const around = css.slice(Math.max(0, idx - 12), idx + 40);
    return !around.includes(":is(:hover, [data-passive-hover=\"true\"])");
  });
  assert.deepEqual(bareHoverMatches, [], "Found bare :hover selector without passive hover pairing");
});
