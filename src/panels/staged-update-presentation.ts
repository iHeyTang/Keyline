import type { PlannedRestartResumeSummary, UpdateStateSnapshot } from "../../packages/agent/protocol.ts";

export type StagedUpdateCardVisualState = "ui_only" | "draining" | "busy" | "ready";

export function formatPlannedRestartResumeWhisper(summary: PlannedRestartResumeSummary): string {
  const parts: string[] = [];
  if (summary.resumedCount > 0) parts.push(`已自动续跑 ${summary.resumedCount} 项任务`);
  if (summary.reattachedAsyncCommandCount > 0) parts.push(`已重新接管 ${summary.reattachedAsyncCommandCount} 条后台命令`);
  if (summary.failedCount > 0) parts.push(`另有 ${summary.failedCount} 项需手动确认`);
  if (parts.length === 0) return "Keyline 已平滑更新完成";
  return `Keyline 已更新完成：${parts.join("，")}`;
}

export function describeStagedUpdateBanner(updateState: UpdateStateSnapshot): {
  visualState: StagedUpdateCardVisualState;
  title: string;
  detail: string;
  tooltip: string;
  applyLabel: string;
  drainLabel: string;
  showDrainButton: boolean;
  draining: boolean;
} {
  const staged = updateState.stagedUpdate!;
  const work = updateState.workStatus;
  const activeCount = work.activeItems.length;
  const isRelease = staged.source === "release_updater";
  const versionTag = isRelease
    ? `v${staged.version}`
    : (staged.revision ? staged.revision.slice(0, 7) : `v${staged.version}`);
  const headerMeta = isRelease
    ? `Keyline v${staged.version} 更新包已就绪`
    : `Keyline 开发版 (${versionTag}) 已就绪`;
  const tooltip = work.activeItems.length > 0
    ? `${headerMeta}\n当前活跃工作：\n${work.activeItems.map((item) => `• ${item.title}`).join("\n")}`
    : `${headerMeta}\n当前没有进行中的任务，可随时切换新版本`;

  if (staged.uiOnly && !work.uiCoupledBusy) {
    return {
      visualState: "ui_only",
      title: isRelease ? `新版 ${versionTag} 就绪` : "界面更新已就绪",
      detail: activeCount > 0
        ? `${activeCount} 项后台保持运行`
        : `${versionTag} · 0 中断热切`,
      tooltip,
      applyLabel: "热切界面",
      drainLabel: "空闲时更新",
      showDrainButton: false,
      draining: false,
    };
  }

  if (work.drainMode) {
    const waitingCount = staged.uiOnly
      ? work.activeBrowserTabs + work.awaitingBrowserTakeovers
      : Math.max(1, activeCount);
    return {
      visualState: "draining",
      title: "待空闲自动更新",
      detail: `等待当前 ${waitingCount} 项完成…`,
      tooltip,
      applyLabel: "立即重启",
      drainLabel: "取消等待",
      showDrainButton: false,
      draining: true,
    };
  }

  if (staged.uiOnly && work.uiCoupledBusy) {
    return {
      visualState: "busy",
      title: isRelease ? `新版 ${versionTag} 就绪` : "界面更新已就绪",
      detail: "浏览器会话中 · 暂不打断",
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
      title: isRelease ? `新版 ${versionTag} 就绪` : "新版本已就绪",
      detail: `${activeCount} 项进行中 · 暂不打断`,
      tooltip,
      applyLabel: "立即平滑重启",
      drainLabel: "空闲时更新",
      showDrainButton: true,
      draining: false,
    };
  }

  return {
    visualState: "ready",
    title: isRelease ? `新版 ${versionTag} 就绪` : "新版本已就绪",
    detail: `${versionTag} · 空闲可切换`,
    tooltip,
    applyLabel: "立即更新重启",
    drainLabel: "空闲时更新",
    showDrainButton: false,
    draining: false,
  };
}
