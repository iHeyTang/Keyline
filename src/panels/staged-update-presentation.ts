import type { PlannedRestartResumeSummary, UpdateStateSnapshot } from "../../packages/agent/protocol.ts";

export function formatPlannedRestartResumeWhisper(summary: PlannedRestartResumeSummary): string {
  const parts: string[] = [];
  if (summary.resumedCount > 0) parts.push(`已自动续跑 ${summary.resumedCount} 项任务`);
  if (summary.reattachedAsyncCommandCount > 0) parts.push(`已重新接管 ${summary.reattachedAsyncCommandCount} 条后台命令`);
  if (summary.failedCount > 0) parts.push(`另有 ${summary.failedCount} 项需手动确认`);
  if (parts.length === 0) return "Keyline 已平滑更新完成";
  return `Keyline 已更新完成：${parts.join("，")}`;
}

export function describeStagedUpdateBanner(updateState: UpdateStateSnapshot): {
  title: string;
  detail: string;
  tooltip: string;
  applyLabel: string;
  showDrainButton: boolean;
  draining: boolean;
} {
  const staged = updateState.stagedUpdate!;
  const work = updateState.workStatus;
  const activeCount = work.activeItems.length;
  const revTag = staged.revision ? staged.revision.slice(0, 7) : "";
  const tooltip = work.activeItems.length > 0
    ? `当前活跃项：\n${work.activeItems.map((item) => `• ${item.title}`).join("\n")}`
    : "当前没有进行中的任务，可随时切换新版本";

  if (staged.uiOnly && !work.uiCoupledBusy) {
    return {
      title: "新版本已就绪（仅界面更新）",
      detail: activeCount > 0
        ? `后台 ${activeCount} 项任务将保持运行，0 中断热切界面`
        : "可直接热切界面，后台守护进程保持运行",
      tooltip,
      applyLabel: "热切界面",
      showDrainButton: false,
      draining: false,
    };
  }

  if (work.drainMode) {
    const waitingCount = staged.uiOnly
      ? work.activeBrowserTabs + work.awaitingBrowserTakeovers
      : Math.max(1, activeCount);
    return {
      title: `等待当前 ${waitingCount} 项工作完成后自动更新…`,
      detail: "已暂停自动派发新任务，现有工作完成后将自动平滑切换",
      tooltip,
      applyLabel: "不等了，立即平滑重启",
      showDrainButton: false,
      draining: true,
    };
  }

  if (staged.uiOnly && work.uiCoupledBusy) {
    return {
      title: "新版本已就绪（有活跃内置浏览器会话）",
      detail: "已暂存新包，避免中断当前浏览器操作",
      tooltip,
      applyLabel: "立即重启更新",
      showDrainButton: true,
      draining: false,
    };
  }

  if (work.busy) {
    const firstItem = work.activeItems[0]?.title;
    const summary = activeCount === 1 && firstItem
      ? `正在运行「${firstItem}」`
      : `当前有 ${activeCount} 项任务进行中`;
    return {
      title: revTag ? `新版本 (${revTag}) 已就绪` : "新版本已就绪",
      detail: `${summary} · 不会打断，可等空闲自动切或保存断点立即续跑`,
      tooltip,
      applyLabel: "立即平滑重启",
      showDrainButton: true,
      draining: false,
    };
  }

  return {
    title: revTag ? `新版本 (${revTag}) 已就绪` : "新版本已就绪",
    detail: "当前空闲，点击即可切换至新版本",
    tooltip,
    applyLabel: "立即更新重启",
    showDrainButton: false,
    draining: false,
  };
}
