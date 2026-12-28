import type { ResolvedContextActionContribution } from "../../packages/agent/plugins/types.ts";

export type DeskHeaderActionGroup = "primary" | "plugin" | "context";
export type DeskHeaderActionVisibility = "always" | "overflow_only" | "menu_only";
export type DeskHeaderActionTone = "default" | "danger";

export interface DeskHeaderActionDescriptor {
  id: string;
  group: DeskHeaderActionGroup;
  priority: number;
  /** Whether this action folds into the `⋮` overflow menu in compact mode. */
  collapsible: boolean;
  /**
   * "always" renders inline in expanded headers and folds into overflow if collapsible in compact mode.
   * "overflow_only" renders only inside the compact overflow menu (e.g. secondary actions already exposed inline elsewhere).
   * "menu_only" always renders inside the `⋮` overflow menu in both expanded and compact headers.
   */
  visibility?: DeskHeaderActionVisibility;
  tone?: DeskHeaderActionTone;
  dividerBefore?: boolean;
  label: string;
  menuLabel?: string;
  tooltip?: string;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  ariaHaspopup?: "menu" | "dialog";
  ariaExpanded?: boolean;
  onSelect: (anchorEl?: HTMLElement | null) => void;
}

const GROUP_RANK: Record<DeskHeaderActionGroup, number> = {
  primary: 0,
  plugin: 1,
  context: 2,
};

export function sortDeskHeaderActions<T extends DeskHeaderActionDescriptor>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const groupDiff = GROUP_RANK[a.group] - GROUP_RANK[b.group];
    if (groupDiff !== 0) return groupDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id.localeCompare(b.id);
  });
}

export function partitionDeskHeaderActions<T extends DeskHeaderActionDescriptor>(
  items: readonly T[],
  options: { compact: boolean },
): { inline: T[]; overflow: T[] } {
  const ordered = sortDeskHeaderActions(items);
  const inline: T[] = [];
  const overflow: T[] = [];

  for (const item of ordered) {
    const visibility = item.visibility ?? "always";
    if (visibility === "menu_only") {
      overflow.push(item);
      continue;
    }
    if (!options.compact) {
      if (visibility !== "overflow_only") {
        inline.push(item);
      }
      continue;
    }
    if (visibility === "overflow_only" || item.collapsible) {
      overflow.push(item);
    } else {
      inline.push(item);
    }
  }

  overflow.sort((a, b) => {
    const aDanger = a.tone === "danger" ? 1 : 0;
    const bDanger = b.tone === "danger" ? 1 : 0;
    return aDanger - bDanger;
  });

  return { inline, overflow };
}

export function buildPluginDeskHeaderActionDescriptors(
  actions: readonly ResolvedContextActionContribution[],
  onTrigger: (action: ResolvedContextActionContribution) => void,
): DeskHeaderActionDescriptor[] {
  return actions.map((act, index) => ({
    id: `plugin:${act.pluginSlug}:${act.actionId}`,
    group: "plugin",
    priority: index,
    collapsible: true,
    visibility: "always",
    label: act.label,
    menuLabel: act.label,
    tooltip: act.pluginName ? `${act.label} · ${act.pluginName}` : act.label,
    onSelect: () => onTrigger(act),
  }));
}

export type StageContextSubjectKind =
  | "matter"
  | "wiki"
  | "tools"
  | "automations"
  | "external"
  | "empty";

/**
 * Resolves the project associated with the active main stage subject rather than
 * whichever left-rail navigation entry/filter was used to arrive there.
 */
export function resolveStageContextProject<T extends { id: string }>(options: {
  subjectKind: StageContextSubjectKind;
  matterProjectId?: string | null;
  matterLoaded?: boolean;
  scopedProjectId?: string | null;
  wikiOverrideProjectId?: string | null;
  projectsById: ReadonlyMap<string, T>;
}): T | undefined {
  const {
    subjectKind,
    matterProjectId,
    matterLoaded = true,
    scopedProjectId,
    wikiOverrideProjectId,
    projectsById,
  } = options;

  if (wikiOverrideProjectId) {
    const override = projectsById.get(wikiOverrideProjectId);
    if (override) return override;
  }

  if (subjectKind === "matter") {
    if (matterProjectId) {
      const matterProj = projectsById.get(matterProjectId);
      if (matterProj) return matterProj;
    }
    if (!matterLoaded && scopedProjectId) {
      return projectsById.get(scopedProjectId);
    }
    return undefined;
  }

  return scopedProjectId ? projectsById.get(scopedProjectId) : undefined;
}

export interface MatterSwitchSidebarTransition {
  nextOpen: boolean;
  nextFullscreen: boolean;
  nextExtensionId: string;
  resetCompanionTool: boolean;
  resetTransientPreviews: boolean;
}

/**
 * Computes how the right conversation sidebar transitions when switching from one
 * task to another. An open sidebar stays open and follows the newly selected task
 * instead of collapsing; fullscreen split resets so the new task stream is visible.
 */
export function resolveSidebarTransitionOnMatterSwitch(options: {
  prevProjectId?: string | null;
  nextProjectId?: string | null;
  sidebarOpen: boolean;
  activeExtensionId: string;
  explicitOpenExtension?: "browser" | "files" | "tools" | "wiki" | null;
}): MatterSwitchSidebarTransition {
  const {
    nextProjectId,
    sidebarOpen,
    activeExtensionId,
    explicitOpenExtension = null,
  } = options;

  const fallbackExtensionId = activeExtensionId === "tools"
    || (activeExtensionId === "wiki" && nextProjectId === null)
    ? "overview"
    : activeExtensionId;

  return {
    nextOpen: explicitOpenExtension ? true : sidebarOpen,
    nextFullscreen: false,
    nextExtensionId: explicitOpenExtension ?? fallbackExtensionId,
    resetCompanionTool: explicitOpenExtension !== "tools",
    resetTransientPreviews: true,
  };
}

export function formatHeaderFolderTail(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) return `…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return normalized || rawPath;
}

export type MatterHeaderDensity = "wide" | "medium" | "narrow";

export interface MatterHeaderLayoutInput {
  /** Measured border-box width of `.pp-shell-main-head` in CSS px (0 before first measurement). */
  mainHeadWidth: number;
  /** Whether the right conversation sidebar drawer is currently open (padding-right: 10px vs 46px). */
  sideOpen?: boolean;
  /** Whether the task is rendered embedded (e.g. inside another pane rather than top DeskHeader). */
  embedded?: boolean;
  /** Whether a left leading toggle or back button is shown. */
  hasLeadingControl?: boolean;
  /** Whether a project breadcrumb (`project /`) is available. */
  hasProjectCrumb: boolean;
  /** Whether the task status pill is available. */
  hasStatusPill: boolean;
  /** Number of members in the task group roster. */
  memberCount: number;
  /** Whether an actionable ledger/open-loop chip exists (`ledgerStats.headerChipLabel`). */
  hasLedgerChip: boolean;
  /** Number of workspace plugin status badges (`workspacePlugins.statusBadges.length`). */
  pluginBadgeCount: number;
  /** Number of inline plugin header actions (`workspacePlugins.headerActions.length`). */
  pluginActionCount: number;
  /** Whether the inline Share Conversation button is shown. */
  hasShareButton?: boolean;
  /** Whether the project Wiki toggle button is shown. */
  hasWikiButton: boolean;
}

export interface MatterHeaderLayoutPlan {
  density: MatterHeaderDensity;
  compact: boolean;
  showProjectCrumb: boolean;
  showStatusPill: boolean;
  showMembers: boolean;
  compactMembers: boolean;
  showLedgerChip: boolean;
  /** Whether the Share button stays inline (folds into narrow overflow when false). */
  showShareInline: boolean;
  /** Maximum number of workspace plugin status badges shown inline (remainder folded into `⋮`). */
  maxInlinePluginBadges: number;
  /** True when at least one header context item was folded and should appear in `⋮` summary. */
  hasFoldedSummary: boolean;
}

const MIN_TITLE_BUDGET_PX = 120;
const MIN_ALERT_TITLE_FLOOR_PX = 88;
const LEADING_TOGGLE_PX = 28;
const PROJECT_CRUMB_WIDE_PX = 128;
const PROJECT_CRUMB_COMPACT_PX = 94;
const STATUS_PILL_PX = 86;
const MEMBERS_WIDE_PX = 112;
const MEMBERS_COMPACT_PX = 58;
const LEDGER_CHIP_PX = 124;
const PLUGIN_BADGE_WIDE_PX = 132;
const PLUGIN_BADGE_COMPACT_PX = 104;
const PLUGIN_ACTION_PX = 76;
const SHARE_BTN_PX = 76;
const WIKI_WIDE_PX = 68;
const WIKI_COMPACT_PX = 28;
const OVERFLOW_BTN_PX = 28;

function estimateMatterHeaderChromeWidth(state: {
  hasLeadingControl: boolean;
  showProjectCrumb: boolean;
  compact: boolean;
  showStatusPill: boolean;
  showMembers: boolean;
  compactMembers: boolean;
  showLedgerChip: boolean;
  showShareInline: boolean;
  inlinePluginBadges: number;
  inlinePluginActions: number;
  hasWikiButton: boolean;
  hasOverflowButton: boolean;
}): number {
  const gap = state.compact ? 6 : 10;
  const badgeGap = state.compact ? 6 : 8;
  const actionGap = 4;

  let leadingWidth = 0;
  if (state.hasLeadingControl) leadingWidth += LEADING_TOGGLE_PX;
  if (state.showProjectCrumb) {
    leadingWidth += (leadingWidth > 0 ? 8 : 0) + (state.compact ? PROJECT_CRUMB_COMPACT_PX : PROJECT_CRUMB_WIDE_PX);
  }

  let badgesWidth = 0;
  let badgeCount = 0;
  const addBadge = (width: number) => {
    badgesWidth += (badgeCount > 0 ? badgeGap : 0) + width;
    badgeCount += 1;
  };
  if (state.showStatusPill) addBadge(STATUS_PILL_PX);
  if (state.showMembers) addBadge(state.compactMembers ? MEMBERS_COMPACT_PX : MEMBERS_WIDE_PX);
  if (state.showLedgerChip) addBadge(LEDGER_CHIP_PX);
  if (badgeCount > 0) badgesWidth += badgeGap;

  let actionsWidth = 0;
  let actionCount = 0;
  const addAction = (width: number) => {
    actionsWidth += (actionCount > 0 ? actionGap : 0) + width;
    actionCount += 1;
  };
  if (state.showShareInline) {
    addAction(SHARE_BTN_PX);
  }
  if (state.inlinePluginActions > 0) {
    addAction(state.inlinePluginActions * PLUGIN_ACTION_PX + Math.max(0, state.inlinePluginActions - 1) * actionGap);
  }
  if (state.inlinePluginBadges > 0) {
    const perBadge = state.compact ? PLUGIN_BADGE_COMPACT_PX : PLUGIN_BADGE_WIDE_PX;
    addAction(state.inlinePluginBadges * perBadge + Math.max(0, state.inlinePluginBadges - 1) * 6);
  }
  if (state.hasWikiButton) {
    addAction(state.compact ? WIKI_COMPACT_PX : WIKI_WIDE_PX);
  }
  if (state.hasOverflowButton) {
    addAction(OVERFLOW_BTN_PX);
  }

  const dragMin = state.compact ? 4 : 12;
  const sectionGaps = (leadingWidth > 0 ? gap : 0) + gap * 2;
  return leadingWidth + badgesWidth + actionsWidth + dragMin + sectionGaps;
}

/**
 * Computes a 3-tier ("wide" | "medium" | "narrow") single-row responsive layout plan
 * for MatterXrayView's DeskHeader. Always preserves readable space for the task title
 * and degrades secondary pills in strict priority order so items never collide.
 */
export function resolveMatterHeaderLayout(input: MatterHeaderLayoutInput): MatterHeaderLayoutPlan {
  const hasLeadingControl = input.hasLeadingControl ?? true;
  const hasMembers = input.memberCount > 0;
  const hasShareButton = Boolean(input.hasShareButton);
  const maxWidePluginBadges = Math.min(input.pluginBadgeCount, 2);

  if (input.embedded || input.mainHeadWidth <= 0) {
    return {
      density: "wide",
      compact: false,
      showProjectCrumb: input.hasProjectCrumb,
      showStatusPill: input.hasStatusPill,
      showMembers: hasMembers,
      compactMembers: false,
      showLedgerChip: input.hasLedgerChip,
      showShareInline: hasShareButton,
      maxInlinePluginBadges: maxWidePluginBadges,
      hasFoldedSummary: input.pluginBadgeCount > maxWidePluginBadges,
    };
  }

  const rightInset = input.sideOpen ? 10 : 46;
  const availableWidth = Math.max(0, input.mainHeadWidth - rightInset);

  const state = {
    density: "wide" as MatterHeaderDensity,
    compact: false,
    hasLeadingControl,
    showProjectCrumb: input.hasProjectCrumb,
    showStatusPill: input.hasStatusPill,
    showMembers: hasMembers,
    compactMembers: false,
    showLedgerChip: input.hasLedgerChip,
    showShareInline: hasShareButton,
    inlinePluginBadges: maxWidePluginBadges,
    inlinePluginActions: input.pluginActionCount,
    hasWikiButton: input.hasWikiButton,
  };

  const hasOverflowButton = () => Boolean(
    (hasShareButton && !state.showShareInline)
    || state.inlinePluginActions < input.pluginActionCount
    || state.inlinePluginBadges < input.pluginBadgeCount
    || (input.hasProjectCrumb && !state.showProjectCrumb)
    || (input.hasStatusPill && !state.showStatusPill)
    || (hasMembers && !state.showMembers)
    || (input.hasLedgerChip && !state.showLedgerChip),
  );

  const fitsTitle = (minTitlePx = MIN_TITLE_BUDGET_PX) =>
    availableWidth - estimateMatterHeaderChromeWidth({ ...state, hasOverflowButton: hasOverflowButton() }) >= minTitlePx;

  // Step 1: Enter "medium" tier — compress verbose labels (Wiki → icon, members → avatars, cap 1 plugin badge)
  if (!fitsTitle()) {
    state.density = "medium";
    state.compact = true;
    state.compactMembers = true;
    state.inlinePluginActions = 0;
    state.inlinePluginBadges = Math.min(state.inlinePluginBadges, 1);
  }

  // Step 2: Enter "narrow" tier — fold workspace plugin status badges into `⋮` overflow summary
  if (!fitsTitle() && state.inlinePluginBadges > 0) {
    state.density = "narrow";
    state.inlinePluginBadges = 0;
  }

  // Step 2b: Fold inline Share button into responsive `⋮` overflow before hiding context pills
  if (!fitsTitle() && state.showShareInline) {
    state.density = "narrow";
    state.showShareInline = false;
  }

  // Step 3: Fold project breadcrumb into responsive `⋮` overflow summary
  if (!fitsTitle() && state.showProjectCrumb) {
    state.density = "narrow";
    state.showProjectCrumb = false;
  }

  // Step 4: Fold secondary status pill into `⋮` overflow summary
  if (!fitsTitle() && state.showStatusPill) {
    state.density = "narrow";
    state.showStatusPill = false;
  }

  // Step 5: Ultra-narrow — fold member avatar stack into `⋮` overflow summary
  if (!fitsTitle() && state.showMembers) {
    state.density = "narrow";
    state.showMembers = false;
  }

  // Step 6: Extreme ultra-narrow — fold final ledger alert chip only if title would dip below floor
  if (!fitsTitle(MIN_ALERT_TITLE_FLOOR_PX) && state.showLedgerChip) {
    state.density = "narrow";
    state.showLedgerChip = false;
  }

  const hasFoldedSummary = Boolean(
    (input.hasProjectCrumb && !state.showProjectCrumb)
    || (input.hasStatusPill && !state.showStatusPill)
    || (hasMembers && !state.showMembers)
    || (input.hasLedgerChip && !state.showLedgerChip)
    || input.pluginBadgeCount > state.inlinePluginBadges,
  );

  return {
    density: state.density,
    compact: state.compact,
    showProjectCrumb: state.showProjectCrumb,
    showStatusPill: state.showStatusPill,
    showMembers: state.showMembers,
    compactMembers: state.compactMembers,
    showLedgerChip: state.showLedgerChip,
    showShareInline: state.showShareInline,
    maxInlinePluginBadges: state.inlinePluginBadges,
    hasFoldedSummary,
  };
}
