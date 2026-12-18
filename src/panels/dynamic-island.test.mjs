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
  formatIslandElapsedCompact,
  reconcileIslandLayout,
  reorderIslandWidgets,
  resolveCompactPillSyncPayload,
  resolveCompactPresentation,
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
  assert.equal(sync.rightText, "85%");
  assert.equal(sync.rightPercent, 85);
});

test("DynamicIslandWindow and CSS support passive hover without window focus, zero-resize two-window sync, Bento quota board, and clean approval styling", () => {
  const tsx = fs.readFileSync(new URL("./DynamicIslandWindow.tsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("./dynamic-island.css", import.meta.url), "utf8");
  const objc = fs.readFileSync(new URL("../../src-tauri/src/platform/macos/island.m", import.meta.url), "utf8");

  assert.match(objc, /NSWindowAnimationBehaviorNone/);
  assert.match(objc, /constrainFrameRect:toScreen:/);
  assert.match(tsx, /"dynamic-island-pointer"/);
  assert.match(tsx, /"dynamic-island-metrics"/);
  assert.match(tsx, /"dynamic-island-hover-expand"/);
  assert.match(tsx, /"dynamic_island_set_pointer_cursor"/);
  assert.match(tsx, /"dynamic_island_morph_stage"/);
  assert.match(tsx, /"dynamic_island_sync_pill"/);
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
  assert.match(tsx, /<PartnerAvatar\s+agent=/);
  assert.match(tsx, /di-status-pill/);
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
