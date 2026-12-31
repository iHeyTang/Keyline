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
  estimateCompactWingWidth,
  formatIslandElapsedCompact,
  orderQuotaRingsForIsland,
  reconcileIslandLayout,
  reorderIslandWidgets,
  resolveCompactPillSyncPayload,
  resolveCompactPresentation,
  resolveCompactQuotaFocus,
  resolveIslandBarHeight,
  resolveIslandStageGeometry,
  resolveIslandWindowSize,
  shouldAutoExpandOnHover,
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

test("summarizeRuntimeQuotaRings computes independent multi-group pools (Antigravity) and cleans redundant plan labels (DeepSeek Harness)", () => {
  const providers = [
    { id: "rt:agy", name: "Antigravity", preset: "agy", kind: "cli_process", command: "agy", config: {}, available: true, createdAt: 1, updatedAt: 1 },
    { id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", command: "codex", config: {}, available: true, createdAt: 1, updatedAt: 1 },
    { id: "rt:dsh", name: "DeepSeek Harness", preset: "dsh", kind: "cli_process", command: "dsh", config: {}, available: true, createdAt: 1, updatedAt: 1 },
    { id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", command: "claude", config: {}, available: true, createdAt: 1, updatedAt: 1 },
  ];
  const quotas = [
    {
      providerId: "rt:agy",
      preset: "agy",
      billingMode: "subscription",
      planLabel: "Antigravity 账号",
      windows: [
        { id: "g-5h", group: "Gemini", label: "Gemini · 5 小时", usedPercent: 18.8, remainingPercent: 81.2, status: "ok" },
        { id: "g-7d", group: "Gemini", label: "Gemini · 7 天", usedPercent: 96.5, remainingPercent: 3.5, status: "warning" },
        { id: "c-5h", group: "Claude/GPT", label: "Claude/GPT · 5 小时", usedPercent: 0, remainingPercent: 100, status: "ok" },
        { id: "c-7d", group: "Claude/GPT", label: "Claude/GPT · 7 天", usedPercent: 100, remainingPercent: 0, status: "limit_reached" },
      ],
    },
    {
      providerId: "rt:codex",
      preset: "codex",
      billingMode: "subscription",
      planLabel: "ChatGPT Pro",
      windows: [
        { id: "codex-7d", label: "7 天窗口", usedPercent: 14, remainingPercent: 86, status: "ok" },
      ],
    },
    {
      providerId: "rt:dsh",
      preset: "dsh",
      billingMode: "subscription",
      planLabel: "DeepSeek Harness",
      windows: [],
    },
    {
      providerId: "rt:claude",
      preset: "claude",
      billingMode: "subscription",
      planLabel: "Claude Max",
      windows: [],
    },
  ];

  const rings = summarizeRuntimeQuotaRings(providers, quotas, 6);
  assert.equal(rings.length, 4);

  // Live percentage rings ranked highest available first: Codex 86% > AGY 3.5%
  assert.equal(rings[0]?.shortName, "Codex");
  assert.equal(rings[0]?.valueText, "86%");
  assert.equal(rings[0]?.tone, "ok");

  // AGY must NOT falsely collapse to 0% when Gemini pool still has 3.5% (and 81.2% on 5h),
  // and must NEVER duplicate group prefixes like "Gemini Gemini · 5 小时"!
  assert.equal(rings[1]?.shortName, "AGY");
  assert.equal(rings[1]?.percent, 3.5);
  assert.equal(rings[1]?.valueText, "3.5%");
  assert.equal(rings[1]?.tone, "warn");
  assert.equal(rings[1]?.subLabel, "Gemini");
  assert.match(rings[1]?.detail ?? "", /Gemini 5h 81% \/ 7d 3\.5%/);
  assert.match(rings[1]?.detail ?? "", /Claude\/GPT 5h 100% \/ 7d 0%/);
  assert.doesNotMatch(rings[1]?.detail ?? "", /Gemini\s+Gemini/);
  assert.doesNotMatch(rings[1]?.detail ?? "", /Claude\/GPT\s+Claude\/GPT/);
  assert.equal(rings[1]?.groups?.length, 2);
  assert.equal(rings[1]?.groups?.[0]?.effectivePercent, 3.5);
  assert.equal(rings[1]?.groups?.[0]?.tone, "warn");
  assert.equal(rings[1]?.groups?.[0]?.windows[0]?.label, "5h");
  assert.equal(rings[1]?.groups?.[0]?.windows[0]?.percent, 81.2);
  assert.equal(rings[1]?.groups?.[0]?.windows[1]?.label, "7d");
  assert.equal(rings[1]?.groups?.[0]?.windows[1]?.percent, 3.5);
  assert.equal(rings[1]?.groups?.[1]?.effectivePercent, 0);
  assert.equal(rings[1]?.groups?.[1]?.tone, "danger");

  // Claude Max strips redundant "Claude " prefix -> "Max"
  const claude = rings.find((r) => r.providerId === "rt:claude");
  assert.equal(claude?.shortName, "Claude");
  assert.equal(claude?.valueText, "Max");

  // DeepSeek Harness uses clean "DeepSeek" shortName and NEVER duplicates "DeepSeek H" into valueText
  const dsh = rings.find((r) => r.providerId === "rt:dsh");
  assert.equal(dsh?.shortName, "DeepSeek");
  assert.notEqual(dsh?.valueText, "DeepSeek H");
  assert.notEqual(dsh?.valueText, "DeepSeek");

  // Installed but unauthenticated engines (e.g. Claude CLI installed locally without login) must be hidden!
  const filteredWithAuth = summarizeRuntimeQuotaRings(
    providers,
    quotas,
    6,
    [
      { providerId: "rt:codex", preset: "codex", status: "authenticated", checkedAt: 1 },
      { providerId: "rt:agy", preset: "agy", status: "authenticated", checkedAt: 1 },
      { providerId: "rt:claude", preset: "claude", status: "unauthenticated", checkedAt: 1 },
      { providerId: "rt:dsh", preset: "dsh", status: "authenticated", checkedAt: 1 },
    ],
  );
  assert.equal(filteredWithAuth.some((r) => r.providerId === "rt:claude"), false);
  assert.equal(filteredWithAuth.some((r) => r.providerId === "rt:dsh"), true);
  assert.equal(filteredWithAuth.length, 3);

  // When ALL groups in AGY hit 0%, it genuinely reports 0% danger
  const exhausted = summarizeRuntimeQuotaRings(
    [providers[0]],
    [{
      providerId: "rt:agy",
      preset: "agy",
      billingMode: "subscription",
      windows: [
        { id: "g-7d", group: "Gemini", label: "7 天", usedPercent: 100, remainingPercent: 0, status: "limit_reached" },
        { id: "c-7d", group: "Claude/GPT", label: "7 天", usedPercent: 100, remainingPercent: 0, status: "limit_reached" },
      ],
    }],
    6,
  );
  assert.equal(exhausted[0]?.percent, 0);
  assert.equal(exhausted[0]?.valueText, "0%");
  assert.equal(exhausted[0]?.tone, "danger");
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

  // Stage window stays fixed size across collapse/expand while on expanded stage (0 NSWindow resizes during animation!)
  assert.equal(collapsedNonNotch.stageWidth, expandedNonNotch.stageWidth);
  assert.equal(collapsedNonNotch.stageHeight, expandedNonNotch.stageHeight);
  assert.equal(collapsedNonNotch.stageWidth, 520 + ISLAND_STAGE_MARGIN_X * 2);

  // At rest (stageSurface: "compact"), NSWindow shrinks strictly to pill footprint (exact barHeight, even width -> 0px center shift, zero screenshot ghost box!)
  const restCompactNonNotch = resolveIslandStageGeometry({
    mode: "collapsed",
    stageSurface: "compact",
    metrics: nonNotched,
    expandedWidth: 520,
    expandedContentHeight: 280,
    leftIndicatorCount: 1,
    rightIndicatorCount: 1,
  });
  assert.equal(restCompactNonNotch.stageHeight, 25);
  assert.equal(restCompactNonNotch.stageWidth % 2, 0);
  assert.equal(expandedNonNotch.stageWidth % 2, 0);
  assert.ok(restCompactNonNotch.stageWidth < expandedNonNotch.stageWidth);
  assert.equal(restCompactNonNotch.hitRect.x, 0);
  assert.equal(restCompactNonNotch.hitRect.width, restCompactNonNotch.stageWidth);
  assert.equal(restCompactNonNotch.hitRect.height, 25);

  // Collapsed height matches exact macOS status bar height (25px) and hitRect only covers the top bar
  assert.equal(collapsedNonNotch.shellHeight, 25);
  assert.equal(collapsedNonNotch.hitRect.height, 25);
  assert.equal(collapsedNonNotch.hitRect.y, 0);

  // Expanded height leaves >= 76px bottom margin in stage for unclipped shadow
  assert.equal(expandedNonNotch.shellWidth, 520);
  assert.equal(expandedNonNotch.shellHeight, 280);
  assert.ok(expandedNonNotch.stageHeight - expandedNonNotch.shellHeight >= 76);

  // Peek height stays compact without empty bottom void (<= 58px on 25pt menu bar)
  assert.ok(collapsedNonNotch.peekShellHeight >= 50 && collapsedNonNotch.peekShellHeight <= 58);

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

test("formatIslandElapsedCompact, shouldAutoExpandOnHover, and resolveCompactPillSyncPayload handle edge cases cleanly", () => {
  const base = 1_700_000_000_000;
  assert.equal(formatIslandElapsedCompact(base, base + 42_000), "42s");
  assert.equal(formatIslandElapsedCompact(base, base + 377_000), "6m 17s");
  assert.equal(formatIslandElapsedCompact(base, base + 360_000), "6m");
  assert.equal(formatIslandElapsedCompact(base, base + (72 * 60) * 1000), "1h 12m");
  assert.equal(formatIslandElapsedCompact(base, base + (27 * 3600) * 1000), "1d 3h");

  // Hovering an active Peek alert must NEVER auto-expand into the full expanded dashboard
  assert.equal(shouldAutoExpandOnHover({ expanded: false, hoverToExpand: true, peekAlertActive: true }), false);
  assert.equal(shouldAutoExpandOnHover({ expanded: false, hoverToExpand: true, peekAlertActive: false }), true);
  assert.equal(shouldAutoExpandOnHover({ expanded: false, hoverToExpand: false, peekAlertActive: false }), false);
  assert.equal(shouldAutoExpandOnHover({ expanded: true, hoverToExpand: true, peekAlertActive: false }), false);

  const builtins = buildBuiltinIslandWidgets({
    liveProgressCount: 2,
    urgentCount: 0,
    topQuotaRing: {
      providerId: "rt:codex",
      provider: { id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", command: "codex", config: {}, available: true, createdAt: 1, updatedAt: 1 },
      shortName: "Codex",
      valueText: "85%",
      percent: 85,
      tone: "ok",
      detail: "Codex · 7d 85%",
      isAvailable: true,
    },
  });
  const presentation = resolveCompactPresentation(defaultDynamicIslandLayout(), builtins, []);
  const sync = resolveCompactPillSyncPayload({
    presentation,
    collapsedShellWidth: 220,
    barHeight: 25,
  });
  assert.equal(sync.pillWidth, 220);
  assert.equal(sync.barHeight, 25);
  assert.equal(sync.leftTone, 2); // accent
  assert.equal(sync.rightTone, 1); // ok
  assert.equal(sync.rightIconKey, "codex");
  assert.equal(sync.rightLabel, "Codex");
  assert.equal(sync.rightText, "85%");
  assert.equal(sync.rightPercent, 85);

  // Scheme B (engine icon + 12pt mini ring + %) stays compact while reserving clean notch clearance
  const leftMin = estimateCompactWingWidth(presentation.left);
  const rightMin = estimateCompactWingWidth(presentation.right);
  assert.ok(rightMin >= 70 && rightMin <= 84, `Expected Scheme B right wing width in 70..84px for icon + ring + 85%, got ${rightMin}`);
  // Text-only fallback (no engine icon, e.g. plugin ring widget) still reserves full text label width
  const textFallbackMin = estimateCompactWingWidth([
    { key: "plugin:p:ring", title: "Demo", kind: "ring", label: "Codex", value: "85%", percent: 85, tone: "ok" },
  ]);
  assert.ok(textFallbackMin >= 85, `Expected text-label fallback wing width >= 85px, got ${textFallbackMin}`);
  assert.ok(rightMin < textFallbackMin, "Scheme B icon + ring must be more compact than ring + text label");

  // Non-metered engine (e.g. DeepSeek Ready / Claude Max) also carries rightIconKey with rightPercent = -1
  const nonMeteredBuiltins = buildBuiltinIslandWidgets({
    liveProgressCount: 0,
    urgentCount: 0,
    topQuotaRing: {
      providerId: "rt:dsh",
      provider: { id: "rt:dsh", name: "DeepSeek Harness", preset: "dsh", kind: "cli_process", command: "dsh", config: {}, available: true, createdAt: 1, updatedAt: 1 },
      shortName: "DeepSeek",
      pillLabel: "DS",
      valueText: "就绪",
      tone: "ok",
      detail: "DeepSeek · 已就绪",
      isAvailable: true,
    },
  });
  const nonMeteredPres = resolveCompactPresentation(defaultDynamicIslandLayout(), nonMeteredBuiltins, []);
  const nonMeteredSync = resolveCompactPillSyncPayload({
    presentation: nonMeteredPres,
    collapsedShellWidth: 204,
    barHeight: 24,
  });
  assert.equal(nonMeteredSync.rightIconKey, "dsh");
  assert.equal(nonMeteredSync.rightPercent, -1);
  assert.equal(nonMeteredSync.rightText, "就绪");

  // Plugin metric pinned alone on right wing emits empty rightIconKey so native pill uses text label fallback
  const pluginOnlySync = resolveCompactPillSyncPayload({
    presentation: {
      left: presentation.left,
      right: [{ key: "plugin:wt:status", title: "Worktree", kind: "metric", label: "WT", value: "3", tone: "ok" }],
      peekAlert: null,
      overflowAlertCount: 0,
    },
    collapsedShellWidth: 204,
    barHeight: 24,
  });
  assert.equal(pluginOnlySync.rightIconKey, "");
  assert.equal(pluginOnlySync.rightLabel, "WT");
  assert.equal(pluginOnlySync.rightText, "3");

  const notchedWithLabel = resolveIslandStageGeometry({
    mode: "collapsed",
    metrics: {
      hasNotch: true,
      notchWidth: 196,
      notchHeight: 37,
      menuBarHeight: 37,
      screenWidth: 1512,
      screenHeight: 982,
      scale: 2,
    },
    expandedWidth: 520,
    expandedContentHeight: 300,
    leftIndicatorCount: presentation.left.length,
    rightIndicatorCount: presentation.right.length,
    leftWingMinWidth: leftMin,
    rightWingMinWidth: rightMin,
  });
  const eachWing = (notchedWithLabel.collapsedShellWidth - 196) / 2;
  assert.ok(eachWing >= rightMin - 1, `Expected notch wing (${eachWing}px) to fit estimated width (${rightMin}px)`);
});

test("summarizeRuntimeQuotaRings and resolveCompactQuotaFocus dynamically track active/consumed engines, multi-pool models, and manual pin", () => {
  const now = 1_750_000_000_000;
  const providers = [
    { id: "rt:keyline", name: "Keyline AI", preset: "keyline", kind: "acp_local", command: "builtin:keyline", config: {}, available: true, createdAt: 1, updatedAt: 1 },
    { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", command: "codex", config: {}, available: true, createdAt: 1, updatedAt: 1 },
    { id: "rt:agy", name: "Antigravity", preset: "agy", kind: "cli_process", command: "agy", config: {}, available: true, createdAt: 1, updatedAt: 1 },
  ];
  const quotas = [
    {
      providerId: "rt:keyline",
      preset: "keyline",
      billingMode: "subscription",
      windows: [{ id: "kl-month", label: "月度", usedPercent: 0, remainingPercent: 100, status: "ok" }],
      localUsage: { providerId: "rt:keyline", todayRuns: 0, monthRuns: 0, todayInputTokens: 0, todayOutputTokens: 0, todayEstimatedCostUsd: 0, monthInputTokens: 0, monthOutputTokens: 0, monthEstimatedCostUsd: 0 },
    },
    {
      providerId: "rt:codex",
      preset: "codex",
      billingMode: "subscription",
      windows: [{ id: "codex-5h", label: "5 小时窗口", usedPercent: 58, remainingPercent: 42, status: "ok" }],
      localUsage: { providerId: "rt:codex", todayRuns: 4, monthRuns: 20, todayInputTokens: 0, todayOutputTokens: 0, todayEstimatedCostUsd: 0, monthInputTokens: 0, monthOutputTokens: 0, monthEstimatedCostUsd: 0, lastUsedAt: now - 10 * 60_000 },
    },
    {
      providerId: "rt:agy",
      preset: "agy",
      billingMode: "subscription",
      windows: [
        { id: "g-5h", group: "Gemini", label: "Gemini · 5 小时", usedPercent: 38, remainingPercent: 62, status: "ok" },
        { id: "c-5h", group: "Claude/GPT", label: "Claude/GPT · 5 小时", usedPercent: 0, remainingPercent: 100, status: "ok" },
      ],
      localUsage: { providerId: "rt:agy", todayRuns: 1, monthRuns: 8, todayInputTokens: 0, todayOutputTokens: 0, todayEstimatedCostUsd: 0, monthInputTokens: 0, monthOutputTokens: 0, monthEstimatedCostUsd: 0, lastUsedAt: now - 3 * 60_000 },
    },
  ];

  // Multi-pool AGY with Gemini consumed (62%) & Claude/GPT untouched (100%) must NOT hide behind 100%
  const baseRings = summarizeRuntimeQuotaRings(providers, quotas, 6);
  const agyIdle = baseRings.find((r) => r.providerId === "rt:agy");
  assert.equal(agyIdle?.percent, 62);
  assert.equal(agyIdle?.valueText, "62%");
  assert.equal(agyIdle?.activeGroupLabel, "Gemini");

  // When an active run uses a Claude model on AGY, match that exact pool (100%)
  const claudeActiveRings = summarizeRuntimeQuotaRings(providers, quotas, 6, [], {
    activeModelsByProvider: { "rt:agy": "claude-opus-4-6" },
  });
  const agyClaude = claudeActiveRings.find((r) => r.providerId === "rt:agy");
  assert.equal(agyClaude?.percent, 100);
  assert.equal(agyClaude?.activeGroupLabel, "Claude/GPT");

  // Tier 2 (live_run): actively running Codex (42%) beats idle Keyline AI (100%) and more-recent AGY (62%)
  const liveFocus = resolveCompactQuotaFocus({
    rings: baseRings,
    liveSignals: [{ providerId: "rt:codex", model: "gpt-5.4", startedAt: now - 5_000 }],
    providers,
    nowMs: now,
  });
  assert.equal(liveFocus.source, "live_run");
  assert.equal(liveFocus.ring?.providerId, "rt:codex");
  assert.equal(liveFocus.ring?.valueText, "42%");

  // Tier 2 concurrent runs: picks tightest remaining metered engine (Codex 42% < AGY 62%)
  const concurrentFocus = resolveCompactQuotaFocus({
    rings: baseRings,
    liveSignals: [
      { providerId: "rt:agy", startedAt: now - 1_000 },
      { providerId: "rt:codex", startedAt: now - 5_000 },
    ],
    providers,
    nowMs: now,
  });
  assert.equal(concurrentFocus.source, "live_run");
  assert.equal(concurrentFocus.ring?.providerId, "rt:codex");

  // Tier 3 (recent_usage): idle after runs -> follows most recently used engine (AGY 3 min ago > Codex 10 min ago), NOT idle 100% Keyline AI
  const recentFocus = resolveCompactQuotaFocus({
    rings: baseRings,
    providers,
    nowMs: now,
  });
  assert.equal(recentFocus.source, "recent_usage");
  assert.equal(recentFocus.ring?.providerId, "rt:agy");
  assert.equal(recentFocus.ring?.valueText, "62%");

  // Tier 1 (pinned): explicit pin overrides live runs and recent usage
  const pinnedFocus = resolveCompactQuotaFocus({
    rings: baseRings,
    pinnedQuotaProviderId: "rt:keyline",
    liveSignals: [{ providerId: "rt:codex", startedAt: now }],
    providers,
    nowMs: now,
  });
  assert.equal(pinnedFocus.source, "pinned");
  assert.equal(pinnedFocus.pinned, true);
  assert.equal(pinnedFocus.ring?.providerId, "rt:keyline");

  // Invalid/removed pinned provider gracefully falls back to automatic focus
  const stalePinFocus = resolveCompactQuotaFocus({
    rings: baseRings,
    pinnedQuotaProviderId: "rt:removed",
    providers,
    nowMs: now,
  });
  assert.equal(stalePinFocus.pinned, false);
  assert.equal(stalePinFocus.ring?.providerId, "rt:agy");

  // Expanded Bento ordering places focused engine first
  const ordered = orderQuotaRingsForIsland(baseRings, liveFocus);
  assert.equal(ordered[0]?.providerId, "rt:codex");

  // Tier 4 (lowest_quota): when Keyline has zero local usage (e.g. consumed in external terminal), picks lowest < 100% instead of 100%
  const externalUsageQuotas = quotas.map((q) => ({
    ...q,
    localUsage: { ...q.localUsage, todayRuns: 0, lastUsedAt: undefined },
  }));
  const extRings = summarizeRuntimeQuotaRings(providers, externalUsageQuotas, 6);
  const extFocus = resolveCompactQuotaFocus({ rings: extRings, providers, nowMs: now });
  assert.equal(extFocus.source, "lowest_quota");
  assert.equal(extFocus.ring?.providerId, "rt:codex");
  assert.equal(extFocus.ring?.valueText, "42%");

  // Tier 5 (primary_agent): when all metered engines are 100% and idle, picks the engine bound to active partners
  const allFullQuotas = externalUsageQuotas.map((q) => ({
    ...q,
    windows: q.windows.map((w) => ({ ...w, usedPercent: 0, remainingPercent: 100, status: "ok" })),
  }));
  const fullRings = summarizeRuntimeQuotaRings(providers, allFullQuotas, 6);
  const agentFocus = resolveCompactQuotaFocus({
    rings: fullRings,
    agentProviderIds: ["rt:codex", "rt:codex", "rt:agy"],
    providers,
    nowMs: now,
  });
  assert.equal(agentFocus.source, "primary_agent");
  assert.equal(agentFocus.ring?.providerId, "rt:codex");

  // With >6 configured engines, passing full provider count preserves a 7th consumed/pinned engine for focus & puts it first
  const sevenProviders = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `rt:idle-${i}`,
      name: `Idle ${i}`,
      preset: `idle-${i}`,
      kind: "cli_process",
      command: `idle-${i}`,
      config: {},
      available: true,
      createdAt: 1,
      updatedAt: 1,
    })),
    { id: "rt:active-7", name: "Codex", preset: "codex", kind: "cli_process", command: "codex", config: {}, available: true, createdAt: 1, updatedAt: 1 },
  ];
  const sevenQuotas = [
    ...Array.from({ length: 6 }, (_, i) => ({
      providerId: `rt:idle-${i}`,
      preset: `idle-${i}`,
      billingMode: "subscription",
      windows: [{ id: `w-${i}`, label: "5h", usedPercent: 0, remainingPercent: 100, status: "ok" }],
    })),
    {
      providerId: "rt:active-7",
      preset: "codex",
      billingMode: "subscription",
      windows: [{ id: "w-7", label: "5h", usedPercent: 65, remainingPercent: 35, status: "ok" }],
    },
  ];
  const allSevenRings = summarizeRuntimeQuotaRings(sevenProviders, sevenQuotas, Math.max(12, sevenProviders.length));
  const sevenFocus = resolveCompactQuotaFocus({ rings: allSevenRings, providers: sevenProviders, nowMs: now });
  assert.equal(sevenFocus.source, "lowest_quota");
  assert.equal(sevenFocus.ring?.providerId, "rt:active-7");
  assert.equal(orderQuotaRingsForIsland(allSevenRings, sevenFocus)[0]?.providerId, "rt:active-7");
});

test("DynamicIslandWindow and CSS support passive hover without window focus, zero-resize two-window sync, Bento quota board, and clean approval styling", () => {
  const tsx = fs.readFileSync(new URL("./DynamicIslandWindow.tsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("./dynamic-island.css", import.meta.url), "utf8");
  const objc = fs.readFileSync(new URL("../../src-tauri/src/platform/macos/island.m", import.meta.url), "utf8");
  const buildRs = fs.readFileSync(new URL("../../src-tauri/build.rs", import.meta.url), "utf8");

  assert.match(objc, /NSWindowAnimationBehaviorNone/);
  assert.match(objc, /constrainFrameRect:toScreen:/);
  assert.match(objc, /rightLabel/);
  assert.match(objc, /rightIconImage/);
  assert.match(objc, /keylineResolveCachedPillIcon/);
  assert.match(objc, /#import <ImageIO\/ImageIO\.h>/);
  assert.match(objc, /double iconSize = \(h >= 30\.0\) \? 13\.5 : 12\.5;/);
  assert.match(objc, /double ringOuterD = 12\.0;/);
  assert.match(objc, /double ringStrokeW = 1\.85;/);
  assert.match(objc, /CGContextDrawImage\(/);
  assert.match(objc, /backdrop\.pillOverlayView\.rightIconImage = gPillView\.rightIconImage;/);
  assert.match(objc, /gBackdropView\.pillOverlayView\.rightIconImage = resolvedIcon;/);
  assert.match(objc, /keylineScreenNotchWidth/);
  assert.match(objc, /#import <CoreText\/CoreText\.h>/);
  assert.match(objc, /keylinePillOpticalBaselineY/);
  assert.match(objc, /CTLineDraw/);
  assert.match(objc, /CGContextSetShouldSmoothFonts\(ctx,\s*false\)/);
  assert.match(buildRs, /cargo:rustc-link-lib=framework=CoreText/);
  assert.match(buildRs, /cargo:rustc-link-lib=framework=ImageIO/);
  assert.match(tsx, /"dynamic-island-pointer"/);
  assert.match(tsx, /"dynamic-island-metrics"/);
  assert.match(tsx, /"dynamic-island-hover-expand"/);
  assert.match(tsx, /"dynamic_island_set_pointer_cursor"/);
  assert.match(tsx, /"dynamic_island_morph_stage"/);
  assert.match(tsx, /"dynamic_island_sync_pill"/);
  assert.match(tsx, /rasterizeRuntimeEngineIconPngBase64/);
  assert.match(tsx, /rightIconKey:\s*activeRightIconKey/);
  assert.match(tsx, /rightIconPngBase64:\s*activeRightIconPngBase64/);
  assert.match(tsx, /rightLabel:\s*payload\.rightLabel/);
  assert.match(tsx, /di-compact-engine-icon/);
  assert.match(css, /--runtime-icon-ink:\s*invert\(1\)/);
  assert.match(css, /\.di-compact-chip-engine/);
  assert.match(tsx, /di-qb-pin-btn/);
  assert.match(tsx, /resolveCompactQuotaFocus/);
  assert.match(tsx, /"runtime_auth_status"/);
  assert.match(tsx, /chosenOptionId:\s*option\.id/);
  assert.match(tsx, /isRejectApprovalOption/);
  assert.match(tsx, /data-native-shell/);
  assert.match(tsx, /data-passive-hover/);
  assert.match(tsx, /settingsPage:\s*"dynamic-island"/);
  assert.match(tsx, /di-card-remove-btn/);
  assert.match(tsx, /di-card-resize-handle/);
  assert.match(tsx, /di-wing-preview-pill/);
  assert.match(tsx, /di-hidden-shelf/);
  assert.match(tsx, /di-live-wave/);
  assert.doesNotMatch(tsx, /<PartnerAvatar\s+agent=/);
  assert.doesNotMatch(tsx, /di-status-pill|di-live-status-row|di-roster-stack/);
  assert.doesNotMatch(css, /\.di-status-pill|\.di-live-status-row|\.di-roster-/);
  assert.match(tsx, /di-quota-board/);
  assert.match(tsx, /di-qb-tile/);
  assert.match(tsx, /di-qb-stats/);
  assert.match(css, /grid-auto-rows:\s*92px/);
  assert.doesNotMatch(tsx, /di-apple-card di-quota-board/);
  assert.doesNotMatch(tsx, /di-qb-bar-ready/);
  assert.doesNotMatch(tsx, /di-qb-strip/);
  assert.doesNotMatch(tsx, /di-dismiss-btn/);
  assert.match(tsx, /shouldAutoExpandOnHover/);
  // Time readout must precede the animated waveform so the waveform aligns cleanly down the right rail
  const timeIdx = tsx.indexOf("formatIslandElapsedCompact(card.startedAt");
  const waveIdx = tsx.indexOf("className=\"di-live-wave\"");
  assert.ok(timeIdx > 0 && waveIdx > timeIdx, "Elapsed time must render to the left of di-live-wave");
  assert.doesNotMatch(tsx, /hoveredQuotaId/);
  assert.doesNotMatch(tsx, /section:\s*"partners"/);
  assert.doesNotMatch(css, /rgba\(255,\s*159,\s*10,\s*0\.07\)/);

  // Every :hover rule in dynamic-island.css must also respond to [data-passive-hover="true"]
  const bareHoverMatches = [...css.matchAll(/:hover\b/g)].filter((m) => {
    const idx = m.index ?? 0;
    const around = css.slice(Math.max(0, idx - 12), idx + 40);
    return !around.includes(":is(:hover, [data-passive-hover=\"true\"])");
  });
  assert.deepEqual(bareHoverMatches, [], "Found bare :hover selector without passive hover pairing");
});

test("summarizeRuntimeQuotaRings cleans CodeBuddy/WorkBuddy fallback labels and renders live credits window", () => {
  const provider = {
    id: "rt:codebuddy",
    name: "CodeBuddy / WorkBuddy CLI",
    preset: "codebuddy",
    kind: "cli_process",
    available: true,
    config: {},
    createdAt: 1,
    updatedAt: 1,
  };
  const fallback = summarizeRuntimeQuotaRings(
    [provider],
    [{
      providerId: provider.id,
      preset: "codebuddy",
      coverage: "official_plan",
      source: "WorkBuddy 本地状态",
      billingMode: "subscription",
      planLabel: "腾讯云 CodeBuddy",
      windows: [],
      localUsage: {
        providerId: provider.id,
        todayRuns: 0,
        todayInputTokens: 0,
        todayOutputTokens: 0,
        todayEstimatedCostUsd: 0,
        monthRuns: 0,
        monthInputTokens: 0,
        monthOutputTokens: 0,
        monthEstimatedCostUsd: 0,
      },
      checkedAt: 1,
    }],
    6,
    [{ providerId: provider.id, status: "authenticated", checkedAt: 1 }],
  );
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]?.valueText, "就绪");

  const enterprise = summarizeRuntimeQuotaRings(
    [provider],
    [{
      providerId: provider.id,
      preset: "codebuddy",
      coverage: "live_quota",
      source: "WorkBuddy 企业实时额度",
      billingMode: "enterprise",
      planLabel: "CodeBuddy 企业版",
      creditsBalance: "无限额",
      windows: [],
      localUsage: {
        providerId: provider.id,
        todayRuns: 0,
        todayInputTokens: 0,
        todayOutputTokens: 0,
        todayEstimatedCostUsd: 0,
        monthRuns: 0,
        monthInputTokens: 0,
        monthOutputTokens: 0,
        monthEstimatedCostUsd: 0,
      },
      checkedAt: 1,
    }],
    6,
    [{ providerId: provider.id, status: "authenticated", checkedAt: 1 }],
  );
  assert.equal(enterprise[0]?.valueText, "企业版");

  const live = summarizeRuntimeQuotaRings(
    [provider],
    [{
      providerId: provider.id,
      preset: "codebuddy",
      coverage: "live_quota",
      source: "WorkBuddy 官方实时额度",
      billingMode: "subscription",
      planLabel: "专业版",
      creditsBalance: "1,750 / 2,500",
      windows: [{
        id: "codebuddy-credits",
        label: "周期额度",
        usedPercent: 30,
        remainingPercent: 70,
        limit: 2500,
        used: 750,
        remaining: 1750,
        status: "ok",
      }],
      localUsage: {
        providerId: provider.id,
        todayRuns: 1,
        todayInputTokens: 0,
        todayOutputTokens: 0,
        todayEstimatedCostUsd: 0,
        monthRuns: 3,
        monthInputTokens: 0,
        monthOutputTokens: 0,
        monthEstimatedCostUsd: 0,
      },
      checkedAt: 1,
    }],
    6,
    [{ providerId: provider.id, status: "authenticated", checkedAt: 1 }],
  );
  assert.equal(live[0]?.valueText, "70%");
  assert.equal(live[0]?.percent, 70);
});

test("macOS Dynamic Island uses non-activating NSPanels and reasserts on Space/Full-Screen transitions", () => {
  const islandObjc = fs.readFileSync(
    new URL("../../src-tauri/src/platform/macos/island.m", import.meta.url),
    "utf8",
  );
  assert.match(islandObjc, /@interface KeylineIslandPillPanel\s*:\s*NSPanel/);
  assert.match(islandObjc, /@interface KeylineIslandStagePanel\s*:\s*NSPanel/);
  assert.match(islandObjc, /NSWindowStyleMaskNonactivatingPanel/);
  assert.match(islandObjc, /NSWindowCollectionBehaviorCanJoinAllSpaces/);
  assert.match(islandObjc, /NSWindowCollectionBehaviorFullScreenAuxiliary/);
  assert.match(islandObjc, /NSWorkspaceActiveSpaceDidChangeNotification/);
  assert.match(islandObjc, /NSWindowDidEnterFullScreenNotification/);
  assert.match(islandObjc, /NSWindowDidExitFullScreenNotification/);
});
