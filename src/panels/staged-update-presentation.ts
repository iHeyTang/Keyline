import type {
  PlannedRestartResumeSummary,
  RuntimeWorkActiveItem,
  UpdateStateSnapshot,
} from "../../packages/agent/protocol.ts";

export type StagedUpdateCardVisualState = "ui_only" | "draining" | "busy" | "ready";
export type StagedUpdateTone = "accent" | "busy" | "draining" | "success";

export interface StagedUpdateActiveItemView {
  id: string;
  kind: RuntimeWorkActiveItem["kind"];
  kindLabel: string;
  title: string;
}

export interface StagedUpdateBannerPresentation {
  visualState: StagedUpdateCardVisualState;
  tone: StagedUpdateTone;
  /** Compact horizontal strip label (fits cleanly inside the 156px sidebar footer). */
  stripLabel: string;
  /** Compact status chip shown on the right side of the horizontal strip. */
  stripTag: string;
  /** Popover title. */
  title: string;
  /** Concise version/channel meta shown under the popover title. */
  versionMeta: string;
  /** Clear status pill shown in the popover header. */
  statusBadge: string;
  /** Short one-line status summary. */
  detail: string;
  /** Full multi-line explanation displayed inside the popover. */
  explanation: string;
  /** Reassurance hint displayed in the popover footer. */
  footerHint: string;
  /** Structured active items shown inside the popover when work is running. */
  activeItems: StagedUpdateActiveItemView[];
  /** Tooltip shown on hover while the strip is collapsed. */
  tooltip: string;
  applyLabel: string;
  drainLabel: string;
  showDrainButton: boolean;
  draining: boolean;
}

export interface StagedUpdateRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface StagedUpdateViewportLike {
  width: number;
  height: number;
}

export interface StagedUpdatePopoverPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "up" | "down";
}

function formatActiveItemKind(kind: RuntimeWorkActiveItem["kind"]): string {
  switch (kind) {
    case "foreground_chat":
      return "对话";
    case "matter":
      return "任务";
    case "async_command":
      return "命令";
    case "browser":
      return "网页";
    default:
      return "任务";
  }
}

export function formatPlannedRestartResumeWhisper(summary: PlannedRestartResumeSummary): string {
  const parts: string[] = [];
  if (summary.resumedCount > 0) parts.push(`已自动续跑 ${summary.resumedCount} 项任务`);
  if (summary.reattachedAsyncCommandCount > 0) parts.push(`已重新接管 ${summary.reattachedAsyncCommandCount} 条后台命令`);
  if (summary.failedCount > 0) parts.push(`另有 ${summary.failedCount} 项需手动确认`);
  if (parts.length === 0) return "Keyline 已平滑更新完成";
  return `Keyline 已更新完成：${parts.join("，")}`;
}

export function computeStagedUpdatePopoverPosition(
  anchorRect: StagedUpdateRectLike,
  viewport: StagedUpdateViewportLike,
  options?: {
    preferredWidth?: number;
    edgeGap?: number;
    gap?: number;
    maxPopoverHeight?: number;
  },
): StagedUpdatePopoverPosition {
  const edgeGap = options?.edgeGap ?? 12;
  const gap = options?.gap ?? 8;
  const preferredWidth = options?.preferredWidth ?? 292;
  const maxPopoverHeight = options?.maxPopoverHeight ?? 420;
  const width = Math.min(preferredWidth, Math.max(220, Math.floor(viewport.width - edgeGap * 2)));
  const maxLeft = Math.max(edgeGap, Math.floor(viewport.width - width - edgeGap));
  const left = Math.min(maxLeft, Math.max(edgeGap, Math.round(anchorRect.left)));

  const availableAbove = Math.max(0, Math.floor(anchorRect.top - gap - edgeGap));
  const availableBelow = Math.max(0, Math.floor(viewport.height - anchorRect.bottom - gap - edgeGap));

  if (availableAbove >= 180 || availableAbove >= availableBelow) {
    return {
      left,
      bottom: Math.max(edgeGap, Math.round(viewport.height - anchorRect.top + gap)),
      width,
      maxHeight: Math.min(maxPopoverHeight, Math.max(140, availableAbove)),
      placement: "up",
    };
  }

  return {
    left,
    top: Math.max(edgeGap, Math.round(anchorRect.bottom + gap)),
    width,
    maxHeight: Math.min(maxPopoverHeight, Math.max(140, availableBelow)),
    placement: "down",
  };
}

export function describeStagedUpdateBanner(updateState: UpdateStateSnapshot): StagedUpdateBannerPresentation {
  const staged = updateState.stagedUpdate!;
  const work = updateState.workStatus;
  const activeCount = work.activeItems.length;
  const activeItems: StagedUpdateActiveItemView[] = work.activeItems.map((item) => ({
    id: item.id,
    kind: item.kind,
    kindLabel: formatActiveItemKind(item.kind),
    title: item.title,
  }));
  const isRelease = staged.source === "release_updater";
  const versionTag = isRelease
    ? `v${staged.version}`
    : (staged.revision ? staged.revision.slice(0, 7) : `v${staged.version}`);
  const versionMeta = isRelease
    ? `正式版 ${versionTag}`
    : `开发版 · ${versionTag}`;
  const headerMeta = isRelease
    ? `Keyline v${staged.version} 更新包已就绪`
    : `Keyline 开发版 (${versionTag}) 已就绪`;
  const tooltip = work.activeItems.length > 0
    ? `${headerMeta}\n当前活跃工作：\n${work.activeItems.map((item) => `• ${item.title}`).join("\n")}\n点击展开详情与操作`
    : `${headerMeta}\n当前没有进行中的任务，点击展开更新操作`;

  if (staged.uiOnly && !work.uiCoupledBusy) {
    return {
      visualState: "ui_only",
      tone: "success",
      stripLabel: "界面更新",
      stripTag: "免重启",
      title: isRelease ? `新版 ${versionTag} 就绪` : "界面更新已就绪",
      versionMeta,
      statusBadge: "0 中断热切",
      detail: activeCount > 0
        ? `${activeCount} 项后台保持运行`
        : `${versionTag} · 0 中断热切`,
      explanation: activeCount > 0
        ? `本次仅包含界面改动，直接热切不会中断后台运行中的 ${activeCount} 项工作。`
        : "本次仅包含界面改动，可直接热切至新版本，无需重启后台服务。",
      footerHint: "不中断后台任务",
      activeItems,
      tooltip,
      applyLabel: "热切界面",
      drainLabel: "空闲时更新",
      showDrainButton: false,
      draining: false,
    };
  }

  if (work.drainMode) {
    const waitingCount = staged.uiOnly
      ? Math.max(1, work.activeBrowserTabs + work.awaitingBrowserTakeovers)
      : Math.max(1, activeCount);
    return {
      visualState: "draining",
      tone: "draining",
      stripLabel: "待空闲更新",
      stripTag: `${waitingCount} 项`,
      title: "待空闲自动更新",
      versionMeta,
      statusBadge: `等待 ${waitingCount} 项`,
      detail: `等待当前 ${waitingCount} 项完成…`,
      explanation: staged.uiOnly
        ? `已开启空闲自动更新，当前 ${waitingCount} 个内嵌浏览器会话结束后将自动切换界面。`
        : `已开启空闲自动更新，当前 ${waitingCount} 项工作全部完成后将自动平滑重启并切换。`,
      footerHint: "完成后自动切换",
      activeItems,
      tooltip,
      applyLabel: staged.uiOnly ? "立即重启" : "立即平滑重启",
      drainLabel: "取消等待",
      showDrainButton: false,
      draining: true,
    };
  }

  if (staged.uiOnly && work.uiCoupledBusy) {
    return {
      visualState: "busy",
      tone: "busy",
      stripLabel: "界面更新",
      stripTag: "网页中",
      title: isRelease ? `新版 ${versionTag} 就绪` : "界面更新已就绪",
      versionMeta,
      statusBadge: "网页会话中",
      detail: "浏览器会话中 · 暂不打断",
      explanation: "当前有内嵌浏览器会话正在运行，已暂缓自动切换。可预约空闲后自动更新，或现在立即重启。",
      footerHint: "新包已暂存本地",
      activeItems,
      tooltip,
      applyLabel: "立即重启",
      drainLabel: "空闲时更新",
      showDrainButton: true,
      draining: false,
    };
  }

  if (work.busy) {
    return {
      visualState: "busy",
      tone: "busy",
      stripLabel: "新版本就绪",
      stripTag: activeCount > 0 ? `${activeCount} 项` : "运行中",
      title: isRelease ? `新版 ${versionTag} 就绪` : "新版本已就绪",
      versionMeta,
      statusBadge: activeCount > 0 ? `${activeCount} 项进行中` : "任务进行中",
      detail: activeCount > 0 ? `${activeCount} 项进行中 · 暂不打断` : "任务进行中 · 暂不打断",
      explanation: "检测到进行中的工作，暂不自动打断。可预约空闲时自动更新；立即平滑重启会保存任务进度并在重启后自动续跑。",
      footerHint: "新包已暂存本地",
      activeItems,
      tooltip,
      applyLabel: "立即平滑重启",
      drainLabel: "空闲时更新",
      showDrainButton: true,
      draining: false,
    };
  }

  return {
    visualState: "ready",
    tone: "accent",
    stripLabel: "新版本就绪",
    stripTag: "可更新",
    title: isRelease ? `新版 ${versionTag} 就绪` : "新版本已就绪",
    versionMeta,
    statusBadge: "空闲可切换",
    detail: `${versionTag} · 空闲可切换`,
    explanation: "当前没有进行中的任务，可随时平滑重启并切换到新版本。",
    footerHint: "新包已暂存本地",
    activeItems,
    tooltip,
    applyLabel: "立即更新重启",
    drainLabel: "空闲时更新",
    showDrainButton: false,
    draining: false,
  };
}
