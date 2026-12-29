import type {
  IslandActionButton,
  IslandCompactKind,
  IslandCompactState,
  IslandExpandedState,
  IslandExpandedUiMode,
  IslandPluginAlert,
  IslandTone,
  IslandWidgetHeight,
  IslandWidgetSpan,
  ResolvedIslandWidgetDescriptor,
} from "../../packages/agent/plugins/types.ts";
import type {
  RuntimeAuthStateInfo,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
} from "../../packages/agent/protocol.ts";
import { findRuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import type { DesktopPetNotificationPayload } from "./desktop-pet-bubble.ts";
import { tr } from "../shared/i18n.ts";

export const ISLAND_BUILTIN_KEYS = {
  runtimeQuotas: "builtin:runtime-quotas",
  partnerActivity: "builtin:partner-activity",
  quickActions: "builtin:quick-actions",
} as const;

export const DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS = 220;
export const DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS = 80;
export const DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS = 1_000;
export const DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH = 520;
export const DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH = 420;
export const DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH = 680;
export const DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE = 2;

export type IslandOverlayPriority = "island_first" | "pet_first" | "both";
export type IslandWindowMode = "collapsed" | "peek" | "expanded";

export interface IslandScreenMetrics {
  hasNotch: boolean;
  notchWidth: number;
  notchHeight: number;
  menuBarHeight: number;
  screenWidth: number;
  screenHeight: number;
  scale: number;
}

export interface DynamicIslandLayoutConfig {
  version: 1;
  order: string[];
  spans: Record<string, IslandWidgetSpan>;
  hidden: string[];
  onlyWhenActive: string[];
  compactLeft: string[];
  compactRight: string[];
}

export interface DynamicIslandSettingsRecord {
  showOnStartup: boolean;
  hoverToExpand: boolean;
  hoverDelayMs: number;
  alertsEnabled: boolean;
  followCursorDisplay: boolean;
  expandedWidth: number;
  pinnedQuotaProviderId?: string;
  layout?: DynamicIslandLayoutConfig;
}

export interface UnifiedIslandWidget {
  key: string;
  source: "builtin" | "plugin";
  pluginSlug?: string;
  pluginName?: string;
  pluginIconDataUrl?: string;
  widgetId: string;
  title: string;
  description?: string;
  icon?: string;
  active: boolean;
  defaultSpan: IslandWidgetSpan;
  supportedSpans: IslandWidgetSpan[];
  height: IslandWidgetHeight;
  defaultWhen: "always" | "when_active";
  priority: number;
  compactSpec?: {
    preferredSide: "left" | "right";
    kind: IslandCompactKind;
  };
  compactState?: IslandCompactState;
  compactRuntimeProvider?: RuntimeProviderRecord;
  expandedUi?: IslandExpandedUiMode;
  expandedState?: IslandExpandedState;
  supportsAlerts: boolean;
}

export interface IslandUnifiedAlert {
  id: string;
  source: "system" | "plugin";
  key: string;
  pluginSlug?: string;
  widgetId?: string;
  title: string;
  subtitle?: string;
  body?: string;
  icon?: string;
  tone: IslandTone;
  priority: number;
  durationMs: number;
  approvalId?: string;
  target?: Record<string, unknown>;
  actions?: IslandActionButton[];
  createdAt: number;
}

export interface ResolvedCompactIndicator {
  key: string;
  title: string;
  kind: IslandCompactKind;
  icon?: string;
  runtimeProvider?: RuntimeProviderRecord;
  runtimeBrand?: string;
  label?: string;
  value?: string;
  percent?: number;
  tone: IslandTone;
  pulse?: boolean;
  tooltip?: string;
  preempted?: boolean;
}

export interface IslandCompactPresentation {
  left: ResolvedCompactIndicator[];
  right: ResolvedCompactIndicator[];
  peekAlert: IslandUnifiedAlert | null;
  overflowAlertCount: number;
}

export interface IslandQuotaWindowReadout {
  label: string;
  valueText: string;
  percent: number;
  tone: IslandTone;
}

export interface IslandQuotaGroupReadout {
  label?: string;
  effectivePercent: number;
  tone: IslandTone;
  windows: IslandQuotaWindowReadout[];
}

export interface IslandCompactPillSyncPayload {
  pillWidth: number;
  barHeight: number;
  leftTone: number;
  leftText: string;
  rightTone: number;
  rightIconKey: string;
  rightLabel: string;
  rightText: string;
  rightPercent: number;
}

export interface IslandQuotaStatItem {
  label: string;
  value: string;
}

export interface IslandQuotaRingSummary {
  providerId: string;
  provider: RuntimeProviderRecord;
  shortName: string;
  pillLabel?: string;
  valueText: string;
  subLabel?: string;
  caption?: string;
  metaRight?: string;
  stats?: IslandQuotaStatItem[];
  percent?: number;
  tone: IslandTone;
  detail: string;
  groups?: IslandQuotaGroupReadout[];
  activeGroupLabel?: string;
  todayRuns?: number;
  monthRuns?: number;
  lastUsedAt?: number;
  isAvailable: boolean;
}

export type IslandQuotaFocusSource =
  | "pinned"
  | "live_run"
  | "recent_usage"
  | "lowest_quota"
  | "primary_agent"
  | "fallback";

export interface IslandLiveQuotaSignal {
  providerId?: string;
  model?: string;
  startedAt?: number;
}

export interface IslandRecentUsageSignal {
  providerId: string;
  model?: string;
  at: number;
}

export interface IslandQuotaFocusResolution {
  ring: IslandQuotaRingSummary | undefined;
  source: IslandQuotaFocusSource;
  pinned: boolean;
  reasonLabel?: string;
}

export interface SummarizeQuotaRingsOptions {
  preferredProviderIds?: readonly string[];
  activeModelsByProvider?: Readonly<Record<string, string | undefined>>;
}

export function defaultDynamicIslandLayout(): DynamicIslandLayoutConfig {
  return {
    version: 1,
    order: [
      ISLAND_BUILTIN_KEYS.runtimeQuotas,
      ISLAND_BUILTIN_KEYS.partnerActivity,
      ISLAND_BUILTIN_KEYS.quickActions,
    ],
    spans: {
      [ISLAND_BUILTIN_KEYS.runtimeQuotas]: "full",
      [ISLAND_BUILTIN_KEYS.partnerActivity]: "full",
      [ISLAND_BUILTIN_KEYS.quickActions]: "full",
    },
    hidden: [],
    onlyWhenActive: [],
    compactLeft: [ISLAND_BUILTIN_KEYS.partnerActivity],
    compactRight: [ISLAND_BUILTIN_KEYS.runtimeQuotas],
  };
}

export function defaultDynamicIslandSettings(): DynamicIslandSettingsRecord {
  return {
    showOnStartup: typeof navigator === "undefined" || !/^Win/i.test(navigator.platform),
    hoverToExpand: true,
    hoverDelayMs: DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS,
    alertsEnabled: true,
    followCursorDisplay: false,
    expandedWidth: DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH,
    layout: defaultDynamicIslandLayout(),
  };
}

export function clampIslandHoverDelayMs(raw: number | undefined): number {
  if (!Number.isFinite(raw) || !raw || raw <= 0) return DYNAMIC_ISLAND_DEFAULT_HOVER_DELAY_MS;
  return Math.max(
    DYNAMIC_ISLAND_MIN_HOVER_DELAY_MS,
    Math.min(DYNAMIC_ISLAND_MAX_HOVER_DELAY_MS, Math.round(raw)),
  );
}

export function clampIslandExpandedWidth(raw: number | undefined): number {
  if (!Number.isFinite(raw) || !raw || raw <= 0) return DYNAMIC_ISLAND_DEFAULT_EXPANDED_WIDTH;
  return Math.max(
    DYNAMIC_ISLAND_MIN_EXPANDED_WIDTH,
    Math.min(DYNAMIC_ISLAND_MAX_EXPANDED_WIDTH, Math.round(raw)),
  );
}

export function normalizePinnedQuotaProviderId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 160) : undefined;
}

function dedupeStrings(list: unknown, maxLen = 64): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

export function normalizeDynamicIslandLayout(raw: unknown): DynamicIslandLayoutConfig {
  const fallback = defaultDynamicIslandLayout();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const spans: Record<string, IslandWidgetSpan> = { ...fallback.spans };
  if (obj.spans && typeof obj.spans === "object" && !Array.isArray(obj.spans)) {
    for (const [k, v] of Object.entries(obj.spans as Record<string, unknown>)) {
      if (v === "half" || v === "full") {
        spans[k] = v;
      }
    }
  }
  return {
    version: 1,
    order: Array.isArray(obj.order) ? dedupeStrings(obj.order, 128) : [...fallback.order],
    spans,
    hidden: Array.isArray(obj.hidden) ? dedupeStrings(obj.hidden, 128) : [],
    onlyWhenActive: Array.isArray(obj.onlyWhenActive) ? dedupeStrings(obj.onlyWhenActive, 128) : [],
    compactLeft: Array.isArray(obj.compactLeft)
      ? dedupeStrings(obj.compactLeft, DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE)
      : [...fallback.compactLeft],
    compactRight: Array.isArray(obj.compactRight)
      ? dedupeStrings(obj.compactRight, DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE)
      : [...fallback.compactRight],
  };
}

export function buildBuiltinIslandWidgets(params: {
  liveProgressCount: number;
  urgentCount: number;
  topQuotaRing?: IslandQuotaRingSummary;
  quotaFocus?: IslandQuotaFocusResolution;
}): UnifiedIslandWidget[] {
  const { liveProgressCount, urgentCount, topQuotaRing, quotaFocus } = params;
  const focusedRing = quotaFocus?.ring ?? topQuotaRing;
  const focusTooltip = focusedRing
    ? (quotaFocus?.reasonLabel ? `${focusedRing.detail} · ${quotaFocus.reasonLabel}` : focusedRing.detail)
    : undefined;
  const activityTone: IslandTone = urgentCount > 0
    ? "warn"
    : liveProgressCount > 0
      ? "accent"
      : "ok";
  const activityValue = urgentCount > 0
    ? tr("{count} 待办", "{count} due", { count: urgentCount })
    : liveProgressCount > 0
      ? tr("{count} 运行", "{count} live", { count: liveProgressCount })
      : undefined;

  return [
    {
      key: ISLAND_BUILTIN_KEYS.runtimeQuotas,
      source: "builtin",
      widgetId: "runtime-quotas",
      title: tr("引擎额度", "Engine Quotas"),
      description: tr("实时查看各 AI 引擎剩余额度与套餐状态", "Live remaining quota rings and plans across AI engines"),
      icon: "gauge",
      active: true,
      defaultSpan: "full",
      supportedSpans: ["full", "half"],
      height: "sm",
      defaultWhen: "always",
      priority: 100,
      compactSpec: { preferredSide: "right", kind: "ring" },
      compactState: focusedRing
        ? {
            kind: focusedRing.percent !== undefined ? "ring" : "metric",
            label: focusedRing.pillLabel || focusedRing.shortName,
            value: focusedRing.valueText,
            percent: focusedRing.percent,
            tone: focusedRing.tone,
            tooltip: focusTooltip,
          }
        : {
            kind: "metric",
            value: tr("待命", "Ready"),
            tone: "neutral",
          },
      ...(focusedRing ? { compactRuntimeProvider: focusedRing.provider } : {}),
      expandedUi: "template",
      supportsAlerts: false,
    },
    {
      key: ISLAND_BUILTIN_KEYS.partnerActivity,
      source: "builtin",
      widgetId: "partner-activity",
      title: tr("伙伴动态与审批", "Partners & Approvals"),
      description: tr("汇总进行中的伙伴任务、待拍板审批与近期交付", "Live partner runs, pending approvals, and recent completions"),
      icon: "users",
      active: liveProgressCount > 0 || urgentCount > 0,
      defaultSpan: "full",
      supportedSpans: ["full", "half"],
      height: "sm",
      defaultWhen: "always",
      priority: 95,
      compactSpec: { preferredSide: "left", kind: "dot" },
      compactState: {
        kind: "dot",
        label: urgentCount > 0 || liveProgressCount > 0 ? undefined : "Keyline",
        value: activityValue,
        tone: activityTone,
        pulse: liveProgressCount > 0 || urgentCount > 0,
      },
      expandedUi: "template",
      supportsAlerts: true,
    },
    {
      key: ISLAND_BUILTIN_KEYS.quickActions,
      source: "builtin",
      widgetId: "quick-actions",
      title: tr("快捷操作栏", "Quick Actions"),
      description: tr("一键打开伙伴列表、刷新额度与插件状态，或唤出闪派", "Quickly open Partners, refresh quotas & plugins, or summon Quick Dispatch"),
      icon: "bolt",
      active: true,
      defaultSpan: "full",
      supportedSpans: ["full", "half"],
      height: "sm",
      defaultWhen: "always",
      priority: 90,
      expandedUi: "template",
      supportsAlerts: false,
    },
  ];
}

export function adaptPluginIslandWidget(desc: ResolvedIslandWidgetDescriptor): UnifiedIslandWidget {
  return {
    key: desc.key,
    source: "plugin",
    pluginSlug: desc.pluginSlug,
    pluginName: desc.pluginName,
    pluginIconDataUrl: desc.pluginIconDataUrl,
    widgetId: desc.widgetId,
    title: desc.title,
    description: desc.description,
    icon: desc.icon,
    active: Boolean(desc.state?.active),
    defaultSpan: desc.expanded?.defaultSpan ?? "half",
    supportedSpans: desc.expanded?.supportedSpans?.length
      ? [...desc.expanded.supportedSpans]
      : [desc.expanded?.defaultSpan ?? "half"],
    height: desc.expanded?.height ?? "sm",
    defaultWhen: desc.when,
    priority: desc.priority,
    compactSpec: desc.compact,
    compactState: desc.state?.compact,
    expandedUi: desc.expanded?.ui,
    expandedState: desc.state?.expanded,
    supportsAlerts: desc.supportsAlerts,
  };
}

export interface ReconciledIslandWidgetItem {
  widget: UnifiedIslandWidget;
  span: IslandWidgetSpan;
  hidden: boolean;
  onlyWhenActive: boolean;
  visibleInExpanded: boolean;
  pinnedSide: "left" | "right" | null;
}

export function reconcileIslandLayout(
  rawConfig: DynamicIslandLayoutConfig | undefined,
  widgets: readonly UnifiedIslandWidget[],
  editMode = false,
): {
  config: DynamicIslandLayoutConfig;
  items: ReconciledIslandWidgetItem[];
} {
  const config = normalizeDynamicIslandLayout(rawConfig);
  const byKey = new Map(widgets.map((w) => [w.key, w]));
  const hiddenSet = new Set(config.hidden);
  const onlyActiveSet = new Set(config.onlyWhenActive);
  const leftSet = new Set(config.compactLeft);
  const rightSet = new Set(config.compactRight);

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of config.order) {
    if (byKey.has(key) && !seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  // Place newly discovered plugin widgets cleanly before quick-actions (so quick actions stay anchored at bottom by default)
  const missing = widgets
    .filter((w) => !seen.has(w.key))
    .sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key));
  const quickIdx = orderedKeys.indexOf(ISLAND_BUILTIN_KEYS.quickActions);
  if (quickIdx >= 0 && missing.length > 0) {
    orderedKeys.splice(quickIdx, 0, ...missing.map((w) => w.key));
  } else {
    orderedKeys.push(...missing.map((w) => w.key));
  }

  const items: ReconciledIslandWidgetItem[] = orderedKeys.map((key) => {
    const widget = byKey.get(key)!;
    const requestedSpan = config.spans[key] ?? widget.defaultSpan;
    const span: IslandWidgetSpan = widget.supportedSpans.includes(requestedSpan)
      ? requestedSpan
      : (widget.supportedSpans[0] ?? widget.defaultSpan);
    const hidden = hiddenSet.has(key);
    const hasExplicitOnlyWhenActive = onlyActiveSet.has(key);
    const onlyWhenActive = hasExplicitOnlyWhenActive || (widget.defaultWhen === "when_active" && !config.order.includes(key));
    const hasExpanded = Boolean(widget.expandedUi);
    const visibleInExpanded = hasExpanded && (
      editMode || (!hidden && (!onlyWhenActive || widget.active))
    );
    const pinnedSide = leftSet.has(key) ? "left" : rightSet.has(key) ? "right" : null;
    return {
      widget,
      span,
      hidden,
      onlyWhenActive,
      visibleInExpanded,
      pinnedSide,
    };
  });

  return {
    config: {
      ...config,
      order: orderedKeys,
    },
    items,
  };
}

export function reorderIslandWidgets(
  order: readonly string[],
  fromKey: string,
  toKey: string,
): string[] {
  if (fromKey === toKey) return [...order];
  const next = [...order];
  const fromIdx = next.indexOf(fromKey);
  const toIdx = next.indexOf(toKey);
  if (fromIdx < 0 || toIdx < 0) return next;
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved!);
  return next;
}

export function toggleCompactWingPin(
  config: DynamicIslandLayoutConfig,
  widgetKey: string,
  side: "left" | "right" | null,
): DynamicIslandLayoutConfig {
  const nextLeft = config.compactLeft.filter((k) => k !== widgetKey);
  const nextRight = config.compactRight.filter((k) => k !== widgetKey);
  if (side === "left") {
    nextLeft.push(widgetKey);
    while (nextLeft.length > DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE) nextLeft.shift();
  } else if (side === "right") {
    nextRight.push(widgetKey);
    while (nextRight.length > DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE) nextRight.shift();
  }
  return {
    ...config,
    compactLeft: nextLeft,
    compactRight: nextRight,
  };
}

export function convertSystemNotificationToIslandAlert(
  payload: DesktopPetNotificationPayload,
): IslandUnifiedAlert {
  const tone: IslandTone = payload.tone === "error"
    ? "danger"
    : payload.tone === "warn"
      ? "warn"
      : payload.tone === "ready"
        ? "ok"
        : "accent";
  const priority = payload.kind === "approval" || payload.kind === "decision"
    ? 950
    : payload.kind === "task_failed"
      ? 900
      : payload.kind === "task_done"
        ? 700
        : 500;
  const durationMs = payload.kind === "approval" || payload.kind === "decision"
    ? 22_000
    : 6_000;
  return {
    id: `sys:${payload.id}`,
    source: "system",
    key: ISLAND_BUILTIN_KEYS.partnerActivity,
    title: payload.title,
    subtitle: payload.subtitle ?? undefined,
    body: payload.body,
    tone,
    priority,
    durationMs,
    approvalId: payload.approvalId ?? undefined,
    target: payload.target ?? undefined,
    createdAt: payload.createdAt || Date.now(),
  };
}

export function convertPluginAlertToIslandAlert(alert: IslandPluginAlert): IslandUnifiedAlert {
  return {
    id: `plg:${alert.id}`,
    source: "plugin",
    key: `plugin:${alert.pluginSlug}:${alert.widgetId}`,
    pluginSlug: alert.pluginSlug,
    widgetId: alert.widgetId,
    title: alert.title,
    subtitle: alert.subtitle,
    body: alert.body,
    icon: alert.icon,
    tone: alert.tone,
    priority: alert.priority ?? 600,
    durationMs: alert.durationMs ?? 8_000,
    actions: alert.actions,
    createdAt: alert.createdAt,
  };
}

function resolveCompactRuntimeBrand(
  provider: Pick<RuntimeProviderRecord, "kind" | "preset" | "id" | "name" | "command">,
): string {
  const catalogEntry = findRuntimeCatalogEntry(provider);
  if (catalogEntry) return catalogEntry.preset;
  if (provider.preset === "acp" || provider.kind === "acp_local") return "acp";
  return "custom";
}

function buildCompactIndicatorFromWidget(
  widget: UnifiedIslandWidget,
  preempted = false,
): ResolvedCompactIndicator | null {
  if (!widget.compactSpec && !widget.compactState) return null;
  const kind = widget.compactState?.kind ?? widget.compactSpec?.kind ?? "dot";
  const tone = widget.compactState?.tone ?? "neutral";
  const runtimeProvider = widget.compactRuntimeProvider;
  const runtimeBrand = runtimeProvider ? resolveCompactRuntimeBrand(runtimeProvider) : undefined;
  return {
    key: widget.key,
    title: widget.title,
    kind,
    icon: widget.compactState?.icon ?? widget.icon,
    ...(runtimeProvider ? { runtimeProvider, runtimeBrand } : {}),
    label: widget.compactState?.label,
    value: widget.compactState?.value,
    percent: widget.compactState?.percent,
    tone,
    pulse: widget.compactState?.pulse,
    tooltip: widget.compactState?.tooltip ?? widget.title,
    ...(preempted ? { preempted: true } : {}),
  };
}

/**
 * Resolves compact left/right wing indicators with fixed slot quotas plus dynamic preemption
 * for active high-priority alerts or live activities.
 */
export function resolveCompactPresentation(
  config: DynamicIslandLayoutConfig,
  widgets: readonly UnifiedIslandWidget[],
  activeAlerts: readonly IslandUnifiedAlert[],
): IslandCompactPresentation {
  const byKey = new Map(widgets.map((w) => [w.key, w]));
  const hiddenSet = new Set(config.hidden);

  const pickSide = (keys: readonly string[]): ResolvedCompactIndicator[] => {
    const out: ResolvedCompactIndicator[] = [];
    for (const key of keys) {
      if (out.length >= DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE) break;
      const w = byKey.get(key);
      if (!w || hiddenSet.has(key)) continue;
      if (w.source === "plugin" && !w.active && !w.compactState) continue;
      const ind = buildCompactIndicatorFromWidget(w);
      if (ind) out.push(ind);
    }
    return out;
  };

  let left = pickSide(config.compactLeft);
  let right = pickSide(config.compactRight);

  // Ensure left wing always has a minimal Keyline presence dot so users can locate & hover the island
  if (left.length === 0) {
    const fallbackActivity = byKey.get(ISLAND_BUILTIN_KEYS.partnerActivity);
    const ind = fallbackActivity ? buildCompactIndicatorFromWidget(fallbackActivity) : null;
    left = [
      ind ?? {
        key: ISLAND_BUILTIN_KEYS.partnerActivity,
        title: "Keyline",
        kind: "dot",
        label: "Keyline",
        tone: "ok",
      },
    ];
  }

  // Dynamic preemption: if an active plugin has high priority (>= 70) and compact state, and right wing has room, surface it
  const pinnedKeys = new Set([...left.map((i) => i.key), ...right.map((i) => i.key)]);
  if (right.length < DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE) {
    const activePlugins = widgets
      .filter((w) => w.source === "plugin" && !hiddenSet.has(w.key) && !pinnedKeys.has(w.key) && w.active && w.compactState)
      .sort((a, b) => b.priority - a.priority);
    for (const candidate of activePlugins) {
      if (right.length >= DYNAMIC_ISLAND_MAX_COMPACT_PER_SIDE) break;
      const ind = buildCompactIndicatorFromWidget(candidate, true);
      if (ind) right.push(ind);
    }
  }

  const sortedAlerts = [...activeAlerts].sort((a, b) => b.priority - a.priority || b.createdAt - a.createdAt);
  const peekAlert = sortedAlerts[0] ?? null;
  const overflowAlertCount = Math.max(0, sortedAlerts.length - 1);

  return { left, right, peekAlert, overflowAlertCount };
}

const COMPACT_ENGINE_LABELS: Record<string, string> = {
  keyline: "Keyline AI",
  agy: "AGY",
  codex: "Codex",
  claude: "Claude",
  dsh: "DeepSeek",
  cursor: "Cursor",
  grok: "Grok Build",
  gemini: "Gemini",
  copilot: "Copilot",
  hermes: "Hermes",
  opencode: "OpenCode",
  openclaw: "OpenClaw",
  qwen: "Qwen",
  kimi: "Kimi",
  codebuddy: "CodeBuddy",
  doubao: "豆包",
  trae: "Trae",
  qoder: "Qoder",
  iflow: "iFlow",
  aider: "Aider",
  cline: "Cline",
  goose: "Goose",
  kiro: "Kiro",
  droid: "Droid",
  amp: "Amp",
};

const PILL_ENGINE_TAGS: Record<string, string> = {
  keyline: "Keyline",
  agy: "AGY",
  codex: "Codex",
  claude: "Claude",
  dsh: "DS",
  cursor: "Cursor",
  grok: "Grok",
  gemini: "Gemini",
  copilot: "Copilot",
  hermes: "Hermes",
  opencode: "OC",
  openclaw: "Claw",
  qwen: "Qwen",
  kimi: "Kimi",
  codebuddy: "CB",
  doubao: "豆包",
  trae: "Trae",
  qoder: "Qoder",
  iflow: "iFlow",
  aider: "Aider",
  cline: "Cline",
  goose: "Goose",
  kiro: "Kiro",
  droid: "Droid",
  amp: "Amp",
};

function matchQuotaGroupForModel<T extends { label?: string }>(
  model: string | undefined,
  groups: readonly T[],
): T | undefined {
  const cleanModel = model?.trim().toLowerCase();
  if (!cleanModel || groups.length <= 1) return undefined;
  return groups.find((grp) => {
    const group = grp.label?.trim().toLowerCase() ?? "";
    if (!group) return false;
    if (group.includes("gemini") && /gemini/.test(cleanModel)) return true;
    if (
      (group.includes("claude") || group.includes("gpt"))
      && /(?:claude|sonnet|opus|haiku|gpt|o1|o3|o4|openai|codex)/.test(cleanModel)
    ) {
      return true;
    }
    const tokens = group.split(/[\s/·,_-]+/).filter((token) => token.length >= 2);
    return tokens.some((token) => cleanModel.includes(token));
  });
}

function formatQuotaPercent(raw: number): string {
  const clamped = Math.max(0, Math.min(100, raw));
  if (clamped <= 0) return "0%";
  if (clamped < 10) {
    const oneDec = Number(clamped.toFixed(1));
    return `${oneDec > 0 ? oneDec : 0.1}%`;
  }
  return `${Math.round(clamped)}%`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatCompactWindowLabel(rawLabel: string, groupName?: string): string {
  let text = rawLabel.trim();
  if (groupName) {
    const prefixRe = new RegExp(`^${escapeRegExp(groupName.trim())}\\s*[·•:\\-/|]?\\s*`, "i");
    text = text.replace(prefixRe, "").trim();
  }
  text = text
    .replace(/(\d+)\s*小时(?:窗口)?/g, "$1h")
    .replace(/(\d+)\s*天(?:窗口)?/g, "$1d")
    .replace(/(\d+)\s*分钟(?:窗口)?/g, "$1m")
    .replace(/(\d+)\s*(?:hours?|hrs?)(?:\s*window)?/gi, "$1h")
    .replace(/(\d+)\s*days?(?:\s*window)?/gi, "$1d")
    .replace(/\s*窗口$/g, "")
    .trim();
  return text || rawLabel.trim();
}

function cleanPlanLabelForRing(
  rawPlan: string | undefined,
  shortName: string,
  providerName: string,
): string | null {
  const trimmed = rawPlan?.trim();
  if (!trimmed) return null;
  let cleaned = trimmed
    .replace(/^(chatgpt|openai|claude|anthropic|cursor|github\s+copilot|copilot|antigravity|deepseek|gemini|codebuddy|workbuddy|腾讯云)\s+/i, "")
    .trim();
  if (cleaned.toLowerCase().startsWith(shortName.toLowerCase())) {
    cleaned = cleaned.slice(shortName.length).trim();
  }
  const lower = cleaned.toLowerCase();
  const providerLower = providerName.trim().toLowerCase();
  if (
    !cleaned
    || lower === shortName.toLowerCase()
    || lower === providerLower
    || lower === "codebuddy"
    || lower === "workbuddy"
    || lower === "harness"
    || lower === "cli"
    || lower === "account"
    || cleaned === "账号"
    || cleaned.endsWith("账号")
    || cleaned.includes("按量")
  ) {
    return null;
  }
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

function formatCompactTokenCount(tokens: number): string | undefined {
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
  return `${Math.round(tokens)}`;
}

const UNAUTHENTICATED_HINT_RE = /\b(?:not\s+logged\s+in|unauthenticated|login\s+required|sign\s+in|auth(?:entication)?\s+required)\b|未登录|请先登录|尚未登录/i;

export function summarizeRuntimeQuotaRings(
  providers: readonly RuntimeProviderRecord[],
  quotas: readonly RuntimeQuotaSnapshot[],
  maxItems = 6,
  authStates: readonly RuntimeAuthStateInfo[] = [],
  options: SummarizeQuotaRingsOptions = {},
): IslandQuotaRingSummary[] {
  const quotaById = new Map(quotas.map((q) => [q.providerId, q]));
  const authById = new Map(authStates.map((a) => [a.providerId, a]));
  const preferredSet = new Set(
    (options.preferredProviderIds ?? []).filter((id): id is string => typeof id === "string" && id.trim().length > 0),
  );

  const providerRank = (p: RuntimeProviderRecord): number => {
    const auth = authById.get(p.id)?.status;
    const hasWin = (quotaById.get(p.id)?.windows ?? []).some((w) => Number.isFinite(w.remainingPercent));
    return (preferredSet.has(p.id) ? 16 : 0)
      + (hasWin ? 8 : 0)
      + (auth === "authenticated" ? 4 : auth === "unauthenticated" ? 0 : 2)
      + (p.available ? 1 : 0);
  };

  const dedupedByBrand = new Map<string, RuntimeProviderRecord>();
  for (const p of providers) {
    const groupKey = p.preset || p.id;
    const existing = dedupedByBrand.get(groupKey);
    if (!existing || providerRank(p) > providerRank(existing)) {
      dedupedByBrand.set(groupKey, p);
    }
  }

  const summaries: IslandQuotaRingSummary[] = [];
  for (const provider of dedupedByBrand.values()) {
    const quota = quotaById.get(provider.id);
    const auth = authById.get(provider.id);
    const catalog = findRuntimeCatalogEntry(provider);
    const presetKey = (provider.preset || catalog?.preset || "").toLowerCase();
    const shortName = COMPACT_ENGINE_LABELS[presetKey]
      || catalog?.shortName?.trim()
      || provider.name?.trim()
      || provider.preset
      || provider.id;
    const pillLabel = PILL_ENGINE_TAGS[presetKey] || shortName.slice(0, 7);
    const validWindows = (quota?.windows ?? []).filter((w) => Number.isFinite(w.remainingPercent));

    // Hide engines that are installed/prepared locally but NOT logged in / not ready to use.
    if (validWindows.length === 0) {
      if (!provider.available) continue;
      if (auth?.status === "unauthenticated") continue;
      const hintText = `${quota?.error ?? ""} ${quota?.note ?? ""}`;
      if (
        quota?.billingMode !== "api_key"
        && !quota?.accountLabel
        && UNAUTHENTICATED_HINT_RE.test(hintText)
      ) {
        continue;
      }
    }

    let percent: number | undefined;
    let valueText = "";
    let subLabel: string | undefined;
    let activeGroupLabel: string | undefined;
    let tone: IslandTone = "neutral";
    let detail = provider.name || shortName;
    let groups: IslandQuotaGroupReadout[] | undefined;

    if (validWindows.length > 0) {
      // Group by model family (e.g. Antigravity has independent "Gemini" and "Claude/GPT" pools).
      // Within a single pool, the tightest window (min) governs usability. Across independent pools:
      // 1) If an active model matches a pool, surface that exact pool;
      // 2) Otherwise prefer the tightest still-usable (> 0%) pool so an untouched 100% sibling pool
      //    never hides real consumption on the pool being burned, while a 0% sibling pool does not
      //    falsely mark an otherwise usable engine as 0%.
      const groupMap = new Map<string, typeof validWindows>();
      for (const w of validWindows) {
        const gKey = w.group?.trim() || "__default__";
        const arr = groupMap.get(gKey);
        if (arr) arr.push(w);
        else groupMap.set(gKey, [w]);
      }

      const groupSummaries = [...groupMap.entries()].map(([gKey, list]) => {
        const tightest = [...list].sort((a, b) => a.remainingPercent - b.remainingPercent)[0]!;
        const effectivePct = Math.max(0, Math.min(100, tightest.remainingPercent));
        const gTone: IslandTone = effectivePct <= 0 || tightest.status === "limit_reached"
          ? "danger"
          : effectivePct <= 20 || tightest.status === "warning"
            ? "warn"
            : "ok";
        const cleanGroupLabel = gKey === "__default__" ? undefined : gKey;
        const readoutWindows: IslandQuotaWindowReadout[] = list.map((w) => {
          const pct = Math.max(0, Math.min(100, w.remainingPercent));
          const wTone: IslandTone = pct <= 0 || w.status === "limit_reached"
            ? "danger"
            : pct <= 20 || w.status === "warning"
              ? "warn"
              : "ok";
          return {
            label: formatCompactWindowLabel(w.label, cleanGroupLabel),
            valueText: formatQuotaPercent(pct),
            percent: Number(pct.toFixed(1)),
            tone: wTone,
          };
        });
        const winParts = readoutWindows.map((w) => `${w.label} ${w.valueText}`).join(" / ");
        const groupText = cleanGroupLabel ? `${cleanGroupLabel} ${winParts}` : winParts;
        return {
          key: gKey,
          label: cleanGroupLabel,
          tightest,
          effectivePct,
          tone: gTone,
          groupText,
          readout: {
            ...(cleanGroupLabel ? { label: cleanGroupLabel } : {}),
            effectivePercent: Number(effectivePct.toFixed(1)),
            tone: gTone,
            windows: readoutWindows,
          } satisfies IslandQuotaGroupReadout,
        };
      });

      const activeModel = options.activeModelsByProvider?.[provider.id]
        ?? (presetKey ? options.activeModelsByProvider?.[`preset:${presetKey}`] : undefined);
      const matchedGroup = matchQuotaGroupForModel(activeModel, groupSummaries);
      const usableGroups = groupSummaries.filter((g) => g.effectivePct > 0);
      const selectedGroup = matchedGroup
        ?? (usableGroups.length > 0
          ? [...usableGroups].sort((a, b) => a.effectivePct - b.effectivePct)[0]!
          : groupSummaries[0]!);

      percent = Number(selectedGroup.effectivePct.toFixed(1));
      valueText = formatQuotaPercent(selectedGroup.effectivePct);
      tone = selectedGroup.tone;
      activeGroupLabel = selectedGroup.label;
      if (groupSummaries.length > 1 && selectedGroup.label) {
        const hasExhaustedSibling = groupSummaries.some((g) => g.effectivePct <= 0);
        const hasHigherSibling = groupSummaries.some((g) => g.effectivePct > selectedGroup.effectivePct);
        if (matchedGroup || (selectedGroup.effectivePct > 0 && (hasExhaustedSibling || hasHigherSibling))) {
          subLabel = selectedGroup.label;
        }
      }
      groups = groupSummaries.map((g) => g.readout);
      detail = `${shortName} · ${groupSummaries.map((g) => g.groupText).join(" · ")}`;
    } else if (quota?.billingMode === "api_key") {
      valueText = "BYOK";
      tone = "neutral";
      detail = `${shortName} · ${quota.planLabel?.trim() || "BYOK"}`;
    } else {
      const cleanPlan = cleanPlanLabelForRing(quota?.planLabel, shortName, provider.name || "");
      if (cleanPlan) {
        valueText = cleanPlan;
        tone = "accent";
        detail = `${shortName} · ${quota?.planLabel?.trim() || cleanPlan}`;
      } else if (provider.available) {
        valueText = tr("就绪", "Ready");
        tone = "ok";
        detail = `${shortName} · ${tr("已就绪", "Ready")}`;
      } else {
        valueText = tr("未登录", "Off");
        tone = "neutral";
        detail = `${shortName} · ${tr("未连接", "Not connected")}`;
      }
    }

    const todayRuns = quota?.localUsage?.todayRuns ?? 0;
    const monthRuns = quota?.localUsage?.monthRuns ?? 0;
    const lastUsedAt = quota?.localUsage?.lastUsedAt;
    const monthTokens = (quota?.localUsage?.monthInputTokens ?? 0) + (quota?.localUsage?.monthOutputTokens ?? 0);
    const monthTokensText = formatCompactTokenCount(monthTokens);

    let caption: string | undefined;
    let metaRight: string | undefined;
    let stats: IslandQuotaStatItem[] | undefined;

    if (percent !== undefined) {
      if (todayRuns > 0) {
        metaRight = tr("今日 {count} 次", "{count} today", { count: todayRuns });
      }
    } else {
      stats = [
        {
          label: tr("今日", "Today"),
          value: tr("{count} 次", "{count}", { count: todayRuns }),
        },
        monthTokensText
          ? {
              label: tr("本月 Token", "Month"),
              value: monthTokensText,
            }
          : {
              label: tr("本月", "Month"),
              value: tr("{count} 次", "{count}", { count: monthRuns }),
            },
      ];
      if (provider.detectedVersion) {
        caption = `CLI v${provider.detectedVersion.replace(/^v/i, "")}`;
      } else if (quota?.billingMode === "api_key") {
        caption = tr("API 按量计费", "API pay-as-you-go");
      } else {
        caption = tr("引擎已连接", "Connected");
      }
      if (quota?.billingMode === "api_key") {
        metaRight = tr("按量", "BYOK");
      } else if (quota?.billingMode === "subscription") {
        metaRight = tr("订阅", "Plan");
      }
    }

    summaries.push({
      providerId: provider.id,
      provider,
      shortName: shortName.slice(0, 10),
      pillLabel,
      valueText,
      ...(subLabel ? { subLabel } : {}),
      ...(activeGroupLabel ? { activeGroupLabel } : {}),
      ...(caption ? { caption } : {}),
      ...(metaRight ? { metaRight } : {}),
      ...(stats ? { stats } : {}),
      ...(todayRuns > 0 ? { todayRuns } : {}),
      ...(monthRuns > 0 ? { monthRuns } : {}),
      ...(lastUsedAt && lastUsedAt > 0 ? { lastUsedAt } : {}),
      percent,
      tone,
      detail,
      ...(groups ? { groups } : {}),
      isAvailable: Boolean(provider.available || validWindows.length > 0),
    });
  }

  summaries.sort((a, b) => {
    const aHasPct = a.percent !== undefined ? 1 : 0;
    const bHasPct = b.percent !== undefined ? 1 : 0;
    if (aHasPct !== bHasPct) return bHasPct - aHasPct;
    if (aHasPct && bHasPct && (a.percent ?? 0) !== (b.percent ?? 0)) {
      return (b.percent ?? 0) - (a.percent ?? 0);
    }
    if (a.isAvailable !== b.isAvailable) return (b.isAvailable ? 1 : 0) - (a.isAvailable ? 1 : 0);
    return a.shortName.localeCompare(b.shortName);
  });

  return summaries.slice(0, maxItems);
}

const RECENT_USAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
const FRESH_FULL_USAGE_WINDOW_MS = 2 * 60 * 60 * 1000;

export function resolveCompactQuotaFocus(params: {
  rings: readonly IslandQuotaRingSummary[];
  pinnedQuotaProviderId?: string | null;
  liveSignals?: readonly IslandLiveQuotaSignal[];
  recentSignals?: readonly IslandRecentUsageSignal[];
  agentProviderIds?: readonly string[];
  providers?: readonly RuntimeProviderRecord[];
  nowMs?: number;
}): IslandQuotaFocusResolution {
  const {
    rings,
    pinnedQuotaProviderId,
    liveSignals = [],
    recentSignals = [],
    agentProviderIds = [],
    providers = [],
    nowMs = Date.now(),
  } = params;

  if (rings.length === 0) {
    return { ring: undefined, source: "fallback", pinned: false };
  }

  const ringById = new Map(rings.map((r) => [r.providerId, r]));
  const ringByPreset = new Map<string, IslandQuotaRingSummary>();
  for (const ring of rings) {
    const preset = (ring.provider.preset || "").trim().toLowerCase();
    if (preset && !ringByPreset.has(preset)) {
      ringByPreset.set(preset, ring);
    }
  }
  const providerPresetById = new Map<string, string>();
  for (const p of providers) {
    if (p.preset) providerPresetById.set(p.id, p.preset.toLowerCase());
  }

  const resolveRing = (providerId?: string | null): IslandQuotaRingSummary | undefined => {
    const clean = normalizePinnedQuotaProviderId(providerId);
    if (!clean) return undefined;
    const direct = ringById.get(clean);
    if (direct) return direct;
    const presetFromList = providerPresetById.get(clean);
    if (presetFromList && ringByPreset.has(presetFromList)) {
      return ringByPreset.get(presetFromList);
    }
    if (clean.startsWith("rt:")) {
      const inferredPreset = clean.slice(3).split(":")[0]?.toLowerCase();
      if (inferredPreset && ringByPreset.has(inferredPreset)) {
        return ringByPreset.get(inferredPreset);
      }
    }
    return undefined;
  };

  // 1. Explicit user pin takes top priority whenever that engine is present
  const pinnedRing = resolveRing(pinnedQuotaProviderId);
  if (pinnedRing) {
    return {
      ring: pinnedRing,
      source: "pinned",
      pinned: true,
      reasonLabel: tr("已钉选", "Pinned"),
    };
  }

  // 2. Currently running live engine (prefer metered; if multiple metered engines run concurrently, show tightest remaining %)
  const liveCandidates: Array<{ ring: IslandQuotaRingSummary; startedAt: number }> = [];
  const seenLive = new Set<string>();
  for (const sig of liveSignals) {
    const ring = resolveRing(sig.providerId);
    if (!ring || seenLive.has(ring.providerId)) continue;
    seenLive.add(ring.providerId);
    liveCandidates.push({ ring, startedAt: sig.startedAt ?? 0 });
  }
  const liveMetered = liveCandidates.filter((c) => c.ring.percent !== undefined);
  if (liveMetered.length > 0) {
    liveMetered.sort(
      (a, b) => (a.ring.percent ?? 100) - (b.ring.percent ?? 100)
        || b.startedAt - a.startedAt
        || a.ring.shortName.localeCompare(b.ring.shortName),
    );
    return {
      ring: liveMetered[0]!.ring,
      source: "live_run",
      pinned: false,
      reasonLabel: tr("运行中", "Running"),
    };
  }

  const meteredRings = rings.filter((r) => r.percent !== undefined);
  const hasConsumedMetered = meteredRings.some((r) => (r.percent ?? 100) < 100);

  // 3. Most recently active metered engine (in-memory recent run activity + Keyline localUsage)
  const recentSignalByRing = new Map<string, number>();
  for (const sig of recentSignals) {
    const ring = resolveRing(sig.providerId);
    if (!ring || !Number.isFinite(sig.at) || sig.at <= 0) continue;
    const prev = recentSignalByRing.get(ring.providerId) ?? 0;
    if (sig.at > prev) recentSignalByRing.set(ring.providerId, sig.at);
  }

  const recentMetered = meteredRings
    .map((ring) => ({
      ring,
      recentAt: Math.max(ring.lastUsedAt ?? 0, recentSignalByRing.get(ring.providerId) ?? 0),
    }))
    .filter(({ ring, recentAt }) => {
      if (recentAt <= 0) return false;
      const ageMs = Math.max(0, nowMs - recentAt);
      const isRecent = (ring.todayRuns ?? 0) > 0 || ageMs <= RECENT_USAGE_WINDOW_MS;
      if (!isRecent) return false;
      // If this engine has already reset back to 100% and wasn't touched in the last 2h while
      // another metered engine is actively consumed (< 100%), let Tier 4 surface the consumed one.
      if (hasConsumedMetered && (ring.percent ?? 100) >= 100 && ageMs > FRESH_FULL_USAGE_WINDOW_MS) {
        return false;
      }
      return true;
    });

  if (recentMetered.length > 0) {
    recentMetered.sort(
      (a, b) => b.recentAt - a.recentAt
        || (b.ring.todayRuns ?? 0) - (a.ring.todayRuns ?? 0)
        || (a.ring.percent ?? 100) - (b.ring.percent ?? 100)
        || a.ring.shortName.localeCompare(b.ring.shortName),
    );
    return {
      ring: recentMetered[0]!.ring,
      source: "recent_usage",
      pinned: false,
      reasonLabel: tr("最近活跃", "Recently active"),
    };
  }

  // 4. Lowest remaining metered engine with real consumption (< 100%, catches external CLI usage too!)
  const consumedMetered = meteredRings.filter((r) => (r.percent ?? 100) < 100);
  if (consumedMetered.length > 0) {
    consumedMetered.sort(
      (a, b) => (a.percent ?? 100) - (b.percent ?? 100)
        || (b.monthRuns ?? 0) - (a.monthRuns ?? 0)
        || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
        || a.shortName.localeCompare(b.shortName),
    );
    return {
      ring: consumedMetered[0]!,
      source: "lowest_quota",
      pinned: false,
      reasonLabel: tr("余量最低", "Lowest remaining"),
    };
  }

  // 5. Primary agent's bound metered engine when all metered engines are at 100%
  if (meteredRings.length > 0 && agentProviderIds.length > 0) {
    const counts = new Map<string, { ring: IslandQuotaRingSummary; count: number; firstIdx: number }>();
    agentProviderIds.forEach((pid, idx) => {
      const ring = resolveRing(pid);
      if (!ring || ring.percent === undefined) return;
      const existing = counts.get(ring.providerId);
      if (existing) existing.count += 1;
      else counts.set(ring.providerId, { ring, count: 1, firstIdx: idx });
    });
    if (counts.size > 0) {
      const ranked = [...counts.values()].sort(
        (a, b) => b.count - a.count || a.firstIdx - b.firstIdx,
      );
      return {
        ring: ranked[0]!.ring,
        source: "primary_agent",
        pinned: false,
        reasonLabel: tr("主力引擎", "Primary engine"),
      };
    }
  }

  // 6. Clean fallbacks
  if (meteredRings.length > 0) {
    return { ring: meteredRings[0], source: "fallback", pinned: false };
  }
  if (liveCandidates.length > 0) {
    liveCandidates.sort((a, b) => b.startedAt - a.startedAt);
    return {
      ring: liveCandidates[0]!.ring,
      source: "live_run",
      pinned: false,
      reasonLabel: tr("运行中", "Running"),
    };
  }
  return { ring: rings[0], source: "fallback", pinned: false };
}

export function orderQuotaRingsForIsland(
  rings: readonly IslandQuotaRingSummary[],
  focus: IslandQuotaFocusResolution,
): IslandQuotaRingSummary[] {
  if (!focus.ring) return [...rings];
  const rest = rings.filter((r) => r.providerId !== focus.ring!.providerId);
  return [focus.ring, ...rest];
}

export const ISLAND_STAGE_MARGIN_X = 56;
export const ISLAND_STAGE_BOTTOM_SHADOW_PAD = 76;
export const ISLAND_EAR_HIT_PAD = 16;
export const ISLAND_COMPACT_EAR_PAD = 12;

export type IslandStageSurface = "compact" | "expanded";

export interface IslandStageGeometry {
  stageWidth: number;
  stageHeight: number;
  compactStageWidth: number;
  compactStageHeight: number;
  expandedStageWidth: number;
  expandedStageHeight: number;
  collapsedShellWidth: number;
  peekShellWidth: number;
  peekShellHeight: number;
  barHeight: number;
  shellWidth: number;
  shellHeight: number;
  hitRect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

function toEvenPx(raw: number): number {
  const rounded = Math.ceil(raw);
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

export function resolveIslandBarHeight(metrics: IslandScreenMetrics): number {
  const raw = metrics.hasNotch ? metrics.notchHeight : metrics.menuBarHeight;
  if (!Number.isFinite(raw) || raw <= 0) return 24;
  return Math.max(22, Math.min(48, Math.round(raw)));
}

function estimateCompactTextWidth(text: string | undefined, charPx = 6.4): number {
  if (!text) return 0;
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 0x2e80 ? charPx * 1.7 : charPx;
  }
  return Math.ceil(w);
}

export function estimateCompactWingWidth(indicators: readonly ResolvedCompactIndicator[]): number {
  if (indicators.length === 0) return 0;
  let total = 18;
  for (let i = 0; i < indicators.length; i += 1) {
    const ind = indicators[i]!;
    if (i > 0) total += 8;
    const hasEngineIcon = Boolean(ind.runtimeProvider || ind.runtimeBrand);
    if (ind.kind === "ring" && ind.percent !== undefined) {
      const valW = estimateCompactTextWidth(ind.value ?? `${ind.percent}%`, 7.1);
      if (hasEngineIcon) {
        // Scheme B: 12.5/13.5pt engine icon + 4pt gap + 12pt mini ring + 4pt gap + tabular %
        total += 36 + valW;
      } else {
        const lblW = ind.label ? estimateCompactTextWidth(ind.label, 6.2) + 4 : 0;
        total += 16 + lblW + valW;
      }
    } else if (ind.kind === "dot") {
      const textW = estimateCompactTextWidth(ind.value || ind.label, 6.4);
      total += 12 + (textW > 0 ? textW + 5 : 0);
    } else if (hasEngineIcon) {
      // Engine icon + 4.5pt gap + status text (e.g. BYOK / Max / Ready)
      const valW = estimateCompactTextWidth(ind.value, 6.8);
      total += Math.max(18, 20 + valW);
    } else {
      const lblW = ind.label ? estimateCompactTextWidth(ind.label, 6.2) + 4 : 0;
      const valW = estimateCompactTextWidth(ind.value, 6.6);
      total += Math.max(18, lblW + valW + (ind.icon ? 14 : 0));
    }
  }
  return total;
}

export function resolveIslandStageGeometry(params: {
  mode: IslandWindowMode;
  stageSurface?: IslandStageSurface;
  metrics: IslandScreenMetrics;
  expandedWidth: number;
  expandedContentHeight: number;
  leftIndicatorCount: number;
  rightIndicatorCount: number;
  leftWingMinWidth?: number;
  rightWingMinWidth?: number;
}): IslandStageGeometry {
  const {
    mode,
    stageSurface = "expanded",
    metrics,
    expandedWidth,
    expandedContentHeight,
    leftIndicatorCount,
    rightIndicatorCount,
    leftWingMinWidth,
    rightWingMinWidth,
  } = params;
  const maxScreenW = Math.max(440, (metrics.screenWidth || 1440) - 16);
  const maxScreenH = Math.max(360, (metrics.screenHeight || 900) - 40);
  const barHeight = resolveIslandBarHeight(metrics);

  const clampedExpandedW = toEvenPx(
    Math.min(clampIslandExpandedWidth(expandedWidth), maxScreenW - ISLAND_STAGE_MARGIN_X * 2),
  );
  const expandedStageWidth = toEvenPx(Math.min(clampedExpandedW + ISLAND_STAGE_MARGIN_X * 2, maxScreenW));
  const expandedStageHeight = Math.min(740, maxScreenH);

  const leftW = Math.max(66, leftIndicatorCount * 68, Math.ceil(leftWingMinWidth ?? 0));
  const rightW = Math.max(58, rightIndicatorCount * 66, Math.ceil(rightWingMinWidth ?? 0));

  const collapsedShellWidth = metrics.hasNotch
    ? toEvenPx(
        Math.min(
          Math.max(metrics.notchWidth + Math.max(leftW + rightW, Math.max(leftW, rightW) * 2), 280),
          Math.min(440, clampedExpandedW),
        ),
      )
    : toEvenPx(Math.min(Math.max(196, leftW + rightW + 30), Math.min(340, clampedExpandedW)));

  const baseNotch = metrics.hasNotch ? metrics.notchWidth : 0;
  const peekShellWidth = toEvenPx(Math.min(Math.max(396, baseNotch + 210), clampedExpandedW));
  const peekShellHeight = metrics.hasNotch ? Math.max(barHeight + 40, 76) : Math.max(barHeight + 24, 54);

  const compactStageWidth = toEvenPx(Math.min(expandedStageWidth, collapsedShellWidth + ISLAND_COMPACT_EAR_PAD * 2));
  const compactStageHeight = barHeight;

  const useCompactStage = stageSurface === "compact" && mode === "collapsed";
  const stageWidth = useCompactStage ? compactStageWidth : expandedStageWidth;
  const stageHeight = useCompactStage ? compactStageHeight : expandedStageHeight;

  let shellWidth: number;
  let shellHeight: number;

  if (mode === "expanded") {
    shellWidth = clampedExpandedW;
    shellHeight = Math.max(
      176,
      Math.min(Math.round(expandedContentHeight), expandedStageHeight - ISLAND_STAGE_BOTTOM_SHADOW_PAD),
    );
  } else if (mode === "peek") {
    shellWidth = peekShellWidth;
    shellHeight = peekShellHeight;
  } else {
    shellHeight = barHeight;
    shellWidth = collapsedShellWidth;
  }

  const earPad = mode === "collapsed" ? ISLAND_COMPACT_EAR_PAD : ISLAND_EAR_HIT_PAD;
  const hitWidth = Math.min(stageWidth, shellWidth + earPad * 2);
  const hitX = Math.max(0, (stageWidth - hitWidth) / 2);

  return {
    stageWidth,
    stageHeight,
    compactStageWidth,
    compactStageHeight,
    expandedStageWidth,
    expandedStageHeight,
    collapsedShellWidth,
    peekShellWidth,
    peekShellHeight,
    barHeight,
    shellWidth,
    shellHeight,
    hitRect: {
      x: hitX,
      y: 0,
      width: hitWidth,
      height: shellHeight,
    },
  };
}

export function formatIslandElapsedCompact(startedAt: number, nowMs: number): string {
  const secs = Math.max(1, Math.floor((nowMs - startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const totalMins = Math.floor(secs / 60);
  if (totalMins < 60) {
    const remSecs = secs % 60;
    return remSecs > 0 ? `${totalMins}m ${String(remSecs).padStart(2, "0")}s` : `${totalMins}m`;
  }
  const totalHours = Math.floor(totalMins / 60);
  if (totalHours < 24) {
    const remMins = totalMins % 60;
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function shouldAutoExpandOnHover(params: {
  expanded: boolean;
  hoverToExpand: boolean;
  peekAlertActive: boolean;
}): boolean {
  return !params.expanded && params.hoverToExpand && !params.peekAlertActive;
}

function toneToNativeCode(tone: IslandTone | undefined): number {
  switch (tone) {
    case "ok":
      return 1;
    case "accent":
      return 2;
    case "warn":
      return 3;
    case "danger":
      return 4;
    default:
      return 0;
  }
}

export function resolveCompactPillSyncPayload(params: {
  presentation: IslandCompactPresentation;
  collapsedShellWidth: number;
  barHeight: number;
}): IslandCompactPillSyncPayload {
  const { presentation, collapsedShellWidth, barHeight } = params;
  const primaryLeft = presentation.left[0];
  const primaryRight = presentation.right[0];
  const leftText = (primaryLeft?.value || primaryLeft?.label || "Keyline").trim();
  const rightText = primaryRight
    ? (primaryRight.value || (primaryRight.percent !== undefined ? `${primaryRight.percent}%` : primaryRight.label || "")).trim()
    : "";
  const rawRightLabel = primaryRight?.label?.trim() ?? "";
  const rightLabel = rawRightLabel && rawRightLabel !== rightText ? rawRightLabel : "";
  const rightIconKey = primaryRight?.runtimeBrand?.trim() ?? "";
  const rightPercent = primaryRight?.kind === "ring" && primaryRight.percent !== undefined
    ? primaryRight.percent
    : -1;
  return {
    pillWidth: collapsedShellWidth,
    barHeight,
    leftTone: toneToNativeCode(primaryLeft?.tone ?? "ok"),
    leftText,
    rightTone: toneToNativeCode(primaryRight?.tone ?? "neutral"),
    rightIconKey,
    rightLabel,
    rightText,
    rightPercent,
  };
}

export function resolveIslandWindowSize(params: {
  mode: IslandWindowMode;
  metrics: IslandScreenMetrics;
  expandedWidth: number;
  expandedContentHeight: number;
  leftIndicatorCount: number;
  rightIndicatorCount: number;
}): { width: number; height: number; topOffset: number } {
  const geom = resolveIslandStageGeometry(params);
  return {
    width: geom.shellWidth,
    height: geom.shellHeight,
    topOffset: 0,
  };
}
