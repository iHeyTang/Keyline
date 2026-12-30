import type {
  PlannedRestartResumeSummary,
  RuntimeWorkActiveItem,
  UpdateStateSnapshot,
} from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

export type StagedUpdateCardVisualState = "ui_only" | "broker_safe" | "draining" | "busy" | "ready";
export type StagedUpdateTone = "accent" | "busy" | "draining" | "success";

export type SidebarAppUpdateNotice =
  | {
      kind: "ota_ui";
      version: string;
    }
  | {
      kind: "ota_runtime";
      version: string;
    }
  | {
      kind: "native_download";
      version: string;
      downloadUrl: string;
    };

export function describeSidebarAppUpdate(notice: SidebarAppUpdateNotice): StagedUpdateBannerPresentation {
  if (notice.kind === "ota_ui") {
    return {
      visualState: "ui_only",
      tone: "success",
      stripLabel: tr("界面更新", "UI Update"),
      stripTag: tr("热切", "Reload"),
      title: tr("界面新版本已就绪", "UI Update Ready"),
      versionMeta: `v${notice.version}`,
      statusBadge: tr("不中断任务", "Zero Interrupt"),
      detail: tr("界面新版本 v{version} 已校验就绪", "UI update v{version} is verified and ready", { version: notice.version }),
      explanation: tr(
        "本次仅包含界面改动，可直接刷新切换至 v{version}，正在运行的后台任务不会中断。",
        "This update only changes the UI. Reloading switches to v{version} immediately without interrupting background tasks.",
        { version: notice.version },
      ),
      footerHint: tr("随时可安全刷新，不影响后台进度", "Safe to reload anytime without losing progress"),
      activeItems: [],
      tooltip: tr("界面新版本 v{version} 已就绪，点击查看详情", "UI update v{version} ready — click for details", { version: notice.version }),
      applyLabel: tr("刷新界面", "Reload UI"),
      applyTooltip: tr("立即刷新界面切换到新版本", "Reload the UI to switch to the new version immediately"),
      drainLabel: "",
      showDrainButton: false,
      draining: false,
    };
  }
  if (notice.kind === "ota_runtime") {
    return {
      visualState: "ready",
      tone: "accent",
      stripLabel: tr("新版本就绪", "Update Ready"),
      stripTag: `v${notice.version}`,
      title: tr("Keyline 热更新已就绪", "Keyline Update Ready"),
      versionMeta: `v${notice.version}`,
      statusBadge: tr("免重装", "No Installer"),
      detail: tr("Keyline 热更新 v{version} 已就绪", "Keyline update v{version} is ready", { version: notice.version }),
      explanation: tr(
        "新版本 v{version} 已在后台校验就绪，无需重新下载安装包，点击即可平滑升级。",
        "Version v{version} is verified and ready in the background. Apply now without downloading a new installer.",
        { version: notice.version },
      ),
      footerHint: tr("已暂存的新版本将保留，可随时升级", "The staged update stays ready until you apply it"),
      activeItems: [],
      tooltip: tr("Keyline 热更新 v{version} 已就绪，点击查看详情", "Keyline update v{version} ready — click for details", { version: notice.version }),
      applyLabel: tr("立即更新", "Apply Now"),
      applyTooltip: tr("应用已就绪的热更新", "Apply the ready hot update"),
      drainLabel: "",
      showDrainButton: false,
      draining: false,
    };
  }
  return {
    visualState: "ready",
    tone: "accent",
    stripLabel: tr("有新版本", "Update Available"),
    stripTag: `v${notice.version}`,
    title: tr("发现 Keyline 新版本", "New Keyline Version Available"),
    versionMeta: `v${notice.version}`,
    statusBadge: tr("可下载", "Download"),
    detail: tr("Keyline v{version} 已可下载", "Keyline v{version} is available", { version: notice.version }),
    explanation: tr(
      "已检测到新版 Keyline 安装包（v{version}），可点击前往下载页获取并覆盖安装。",
      "A new Keyline installer (v{version}) is available. Open the download link to install the update.",
      { version: notice.version },
    ),
    footerHint: tr("也可随时在「设置 → 通用」中检查更新", "You can also check updates anytime in Settings → General"),
    activeItems: [],
    tooltip: tr("Keyline v{version} 已可下载，点击查看详情", "Keyline v{version} available — click for details", { version: notice.version }),
    applyLabel: tr("下载更新", "Download Update"),
    applyTooltip: tr("打开下载链接获取 Keyline v{version}", "Open the download link for Keyline v{version}", { version: notice.version }),
    drainLabel: "",
    showDrainButton: false,
    draining: false,
  };
}

export interface StagedUpdateActiveItemTag {
  kind: "approval" | "browser_takeover" | "browser" | "async_command" | "async_subagent";
  label: string;
  tone: "warning" | "info" | "neutral";
}

export interface StagedUpdateActiveItemView {
  id: string;
  kind: RuntimeWorkActiveItem["kind"];
  kindLabel: string;
  title: string;
  tags?: StagedUpdateActiveItemTag[];
  metaLabel?: string;
  brokerProtected?: boolean;
  waitingApproval?: boolean;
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
  applyTooltip: string;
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
      return tr("对话", "Chat");
    case "matter":
      return tr("任务", "Task");
    case "async_command":
      return tr("命令", "Command");
    case "async_subagent":
      return tr("子代理", "Subagent");
    case "browser":
      return tr("网页", "Web");
    default:
      return tr("任务", "Task");
  }
}

function buildActiveItemTags(item: RuntimeWorkActiveItem): StagedUpdateActiveItemTag[] {
  const tags: StagedUpdateActiveItemTag[] = [];
  if (item.waitingApprovalTitle) {
    tags.push({ kind: "approval", label: tr("待审批", "Approval"), tone: "warning" });
  }
  const occupancies = item.occupancies ?? [];
  const hasTakeover = occupancies.includes("browser_takeover");
  const hasBrowser = occupancies.includes("browser") || (item.kind === "browser" && !hasTakeover);
  if (hasTakeover) {
    tags.push({ kind: "browser_takeover", label: tr("待接管", "Takeover"), tone: "warning" });
  } else if (hasBrowser) {
    tags.push({ kind: "browser", label: tr("浏览器", "Browser"), tone: "info" });
  }
  if (occupancies.includes("async_command") || (item.kind === "async_command" && occupancies.length === 0)) {
    tags.push({ kind: "async_command", label: tr("命令", "Cmd"), tone: "neutral" });
  }
  if (occupancies.includes("async_subagent") || (item.kind === "async_subagent" && occupancies.length === 0)) {
    tags.push({ kind: "async_subagent", label: tr("子代理", "Subagent"), tone: "neutral" });
  }
  return tags;
}

function formatActiveItemMeta(tags: StagedUpdateActiveItemTag[]): string | undefined {
  return tags.length > 0 ? tags.map((tag) => tag.label).join(" · ") : undefined;
}

export function formatPlannedRestartResumeWhisper(summary: PlannedRestartResumeSummary): string {
  const parts: string[] = [];
  if ((summary.reattachedLiveRunsCount ?? 0) > 0) {
    const n = summary.reattachedLiveRunsCount!;
    parts.push(tr(
      "已无感接管 {n} 项运行中任务",
      n === 1 ? "kept 1 live task uninterrupted" : "kept {n} live tasks uninterrupted",
      { n },
    ));
  }
  if (summary.resumedCount > 0) {
    parts.push(tr(
      "已自动续跑 {n} 项任务",
      summary.resumedCount === 1 ? "resumed 1 task" : "resumed {n} tasks",
      { n: summary.resumedCount },
    ));
  }
  if (summary.reattachedAsyncCommandCount > 0) {
    parts.push(tr(
      "已重新接管 {n} 条后台命令",
      summary.reattachedAsyncCommandCount === 1
        ? "reattached 1 background command"
        : "reattached {n} background commands",
      { n: summary.reattachedAsyncCommandCount },
    ));
  }
  if (summary.failedCount > 0) {
    parts.push(tr(
      "另有 {n} 项需手动确认",
      summary.failedCount === 1
        ? "1 item needs manual confirmation"
        : "{n} items need manual confirmation",
      { n: summary.failedCount },
    ));
  }
  if (parts.length === 0) return tr("Keyline 已平滑更新完成", "Keyline updated smoothly");
  return tr("Keyline 已更新完成：{summary}", "Keyline updated: {summary}", {
    summary: parts.join(tr("，", ", ")),
  });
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
  const preferredWidth = options?.preferredWidth ?? 312;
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
  const activeItems: StagedUpdateActiveItemView[] = work.activeItems.map((item) => {
    const tags = buildActiveItemTags(item);
    const metaLabel = formatActiveItemMeta(tags);
    return {
      id: item.id,
      kind: item.kind,
      kindLabel: formatActiveItemKind(item.kind),
      title: item.title,
      ...(tags.length > 0 ? { tags } : {}),
      ...(metaLabel ? { metaLabel } : {}),
      ...(item.brokerProtected ? { brokerProtected: true } : {}),
      ...(item.waitingApprovalTitle ? { waitingApproval: true } : {}),
    };
  });
  const totalAiRuns = work.activeForegroundRuns + work.activeBackgroundRuns;
  const hasUnprotectedCommand = work.activeItems.some(
    (item) => (item.unprotectedCommandCount ?? 0) > 0 || (item.kind === "async_command" && item.brokerProtected === false),
  );
  const restartWarning = hasUnprotectedCommand ? tr(
    "建议选择「空闲时更新」。立即重启将无法继续跟踪后台命令，请先核实结果避免重复执行。",
    "Choose Update When Idle. Restarting now stops tracking background commands; verify results before re-running.",
  ) : undefined;
  const allBusyProtectedByBroker = Boolean(
    work.busy
    && !hasUnprotectedCommand
    && !staged.uiOnly
    && !work.uiCoupledBusy
    && work.activeZeroTokenTasks === 0
    && (work.runningAsyncSubagents ?? 0) === 0
    && (
      (totalAiRuns > 0 && (work.brokerProtectedRuns ?? 0) >= totalAiRuns)
      || (totalAiRuns === 0 && work.runningAsyncCommands > 0)
    ),
  );
  const waitingApprovalCount = work.activeItems.filter((item) => Boolean(item.waitingApprovalTitle)).length;
  const isRelease = staged.source === "release_updater";
  const versionTag = isRelease
    ? `v${staged.version}`
    : (staged.revision ? staged.revision.slice(0, 7) : `v${staged.version}`);
  const versionMeta = isRelease
    ? tr("正式版 {version}", "Release {version}", { version: versionTag })
    : tr("开发版 · {version}", "Dev · {version}", { version: versionTag });
  const headerMeta = isRelease
    ? tr("Keyline v{version} 更新包已就绪", "Keyline v{version} update ready", { version: staged.version })
    : tr("Keyline 开发版 ({version}) 已就绪", "Keyline Dev ({version}) ready", { version: versionTag });
  const tooltip = work.activeItems.length > 0
    ? tr(
      "{header}\n当前活跃工作：\n{items}\n点击展开详情与操作",
      "{header}\nActive work:\n{items}\nClick to view details & actions",
      {
        header: headerMeta,
        items: work.activeItems.map((item) => `• ${item.title}`).join("\n"),
      },
    )
    : tr(
      "{header}\n当前没有进行中的任务，点击展开更新操作",
      "{header}\nNo active tasks. Click to view update actions",
      { header: headerMeta },
    );

  if (staged.uiOnly && !work.uiCoupledBusy) {
    return {
      visualState: "ui_only",
      tone: "success",
      stripLabel: tr("界面更新", "UI Update"),
      stripTag: tr("免重启", "Hot Swap"),
      title: isRelease
        ? tr("新版 {version} 就绪", "{version} Ready", { version: versionTag })
        : tr("界面更新已就绪", "UI Update Ready"),
      versionMeta,
      statusBadge: tr("0 中断热切", "Zero-Downtime Swap"),
      detail: activeCount > 0
        ? tr(
          "{count} 项后台保持运行",
          activeCount === 1 ? "1 background task keeps running" : "{count} background tasks keep running",
          { count: activeCount },
        )
        : tr("{version} · 0 中断热切", "{version} · Zero-downtime swap", { version: versionTag }),
      explanation: activeCount > 0
        ? tr(
          "仅界面更新，直接热切不会中断后台运行中的任务。",
          "UI-only update. Hot-swapping won't interrupt running background tasks.",
        )
        : tr(
          "仅界面更新，可直接热切至新版本，无需重启后台。",
          "UI-only update. Hot-swap immediately without restarting background services.",
        ),
      footerHint: "",
      activeItems,
      tooltip,
      applyLabel: tr("热切界面", "Hot-Swap UI"),
      applyTooltip: tr("仅切换界面窗口，后台 Agent 服务保持运行不中断", "Hot-swaps the UI window while keeping the background Agent daemon running"),
      drainLabel: tr("空闲时更新", "Update When Idle"),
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
      stripLabel: tr("待空闲更新", "Update Pending"),
      stripTag: tr("{count} 项", "{count} left", { count: waitingCount }),
      title: tr("待空闲自动更新", "Auto-Update When Idle"),
      versionMeta,
      statusBadge: tr("等待 {count} 项", "Waiting on {count}", { count: waitingCount }),
      detail: tr(
        "等待当前 {count} 项完成…",
        waitingCount === 1 ? "Waiting for 1 active item to finish…" : "Waiting for {count} active items to finish…",
        { count: waitingCount },
      ),
      explanation: staged.uiOnly
        ? tr(
          "已预约空闲更新，当前浏览器会话结束后将自动切换界面。",
          "Auto-update is armed and will switch the UI once the browser session ends.",
        )
        : tr(
          "已预约空闲更新，当前工作完成后将自动切换。",
          "Auto-update is armed and will switch automatically once active work finishes.",
        ),
      footerHint: "",
      activeItems,
      tooltip,
      applyLabel: staged.uiOnly
        ? tr("立即重启", "Restart Now")
        : (allBusyProtectedByBroker ? tr("无感更新重启", "Zero-Loss Restart") : tr("中断并更新", "Interrupt & Update")),
      applyTooltip: restartWarning ?? (allBusyProtectedByBroker
        ? tr("由常驻执行托管层保活当前进程与待审批操作，重启引擎后自动无感接管", "Active processes and pending approvals stay alive in the Runtime Broker and reattach seamlessly")
        : tr("中止当前进行中的推理/命令，重启后按断点摘要自动续跑（已写盘改动保留）", "Interrupts active turns/commands and resumes with a checkpoint brief after restart (disk edits preserved)")),
      drainLabel: tr("取消等待", "Cancel Wait"),
      showDrainButton: false,
      draining: true,
    };
  }

  if (staged.uiOnly && work.uiCoupledBusy) {
    return {
      visualState: "busy",
      tone: "busy",
      stripLabel: tr("界面更新", "UI Update"),
      stripTag: tr("网页中", "Browser"),
      title: isRelease
        ? tr("新版 {version} 就绪", "{version} Ready", { version: versionTag })
        : tr("界面更新已就绪", "UI Update Ready"),
      versionMeta,
      statusBadge: tr("网页会话中", "Browser Active"),
      detail: tr("浏览器会话中 · 暂不打断", "Browser session active · Deferred"),
      explanation: tr(
        "内置浏览器会话运行中，建议空闲时更新，或立即重启切换。",
        "A built-in browser session is active. Update when idle or restart now.",
      ),
      footerHint: "",
      activeItems,
      tooltip,
      applyLabel: tr("立即重启", "Restart Now"),
      applyTooltip: tr("关闭内置浏览器会话并立即切换到新版本", "Closes built-in browser sessions and switches to the new version immediately"),
      drainLabel: tr("空闲时更新", "Update When Idle"),
      showDrainButton: true,
      draining: false,
    };
  }

  if (allBusyProtectedByBroker) {
    return {
      visualState: "broker_safe",
      tone: "success",
      stripLabel: tr("新版本就绪", "Update Ready"),
      stripTag: tr("保活直切", "Zero-Loss"),
      title: isRelease
        ? tr("新版 {version} 就绪", "{version} Ready", { version: versionTag })
        : tr("新版本已就绪", "Update Ready"),
      versionMeta,
      statusBadge: tr("进程保活中", "Live Protected"),
      detail: activeCount > 0
        ? tr(
          "{count} 项任务保活中 · 可无感更新",
          activeCount === 1 ? "1 task protected · Zero-loss update ready" : "{count} tasks protected · Zero-loss update ready",
          { count: activeCount },
        )
        : tr("{version} · 可无感更新", "{version} · Zero-loss update ready", { version: versionTag }),
      explanation: tr(
        "当前工作已托管保活，可直接无感更新重启，不中断任务与审批。",
        "Active work is broker-protected. Restart now without interrupting tasks or pending approvals.",
      ),
      footerHint: "",
      activeItems,
      tooltip,
      applyLabel: tr("无感更新重启", "Zero-Loss Restart"),
      applyTooltip: tr("保留运行中的 AI 进程、后台命令与待审批卡片，引擎重启后立即无感接管", "Keeps running AI processes, background commands, and pending approvals alive across engine restart"),
      drainLabel: tr("空闲时更新", "Update When Idle"),
      showDrainButton: true,
      draining: false,
    };
  }

  if (work.busy) {
    return {
      visualState: "busy",
      tone: "busy",
      stripLabel: tr("新版本就绪", "Update Ready"),
      stripTag: activeCount > 0 ? tr("{count} 项", "{count} busy", { count: activeCount }) : tr("运行中", "Busy"),
      title: isRelease
        ? tr("新版 {version} 就绪", "{version} Ready", { version: versionTag })
        : tr("新版本已就绪", "Update Ready"),
      versionMeta,
      statusBadge: waitingApprovalCount > 0
        ? tr("{count} 项待审批", "{count} awaiting approval", { count: waitingApprovalCount })
        : (activeCount > 0
          ? tr("{count} 项进行中", "{count} active", { count: activeCount })
          : tr("任务进行中", "Tasks Active")),
      detail: activeCount > 0
        ? tr("{count} 项进行中 · 暂不打断", "{count} active · Not interrupting", { count: activeCount })
        : tr("任务进行中 · 暂不打断", "Tasks active · Not interrupting"),
      explanation: restartWarning ?? tr(
        "有任务运行中，建议空闲时更新；立即更新会中断当前进度，重启后自动续跑。",
        "Work is running. Update when idle for zero interruption, or interrupt now and auto-resume after restart.",
      ),
      footerHint: "",
      activeItems,
      tooltip,
      applyLabel: tr("中断并更新", "Interrupt & Update"),
      applyTooltip: restartWarning ?? tr("中止当前未托管的运行回合与待审批项，重启后保留工作区并按断点摘要自动续跑", "Interrupts unprotected active turns and pending approvals, then resumes with a checkpoint brief after restart"),
      drainLabel: tr("空闲时更新", "Update When Idle"),
      showDrainButton: true,
      draining: false,
    };
  }

  return {
    visualState: "ready",
    tone: "accent",
    stripLabel: tr("新版本就绪", "Update Ready"),
    stripTag: tr("可更新", "Ready"),
    title: isRelease
      ? tr("新版 {version} 就绪", "{version} Ready", { version: versionTag })
      : tr("新版本已就绪", "Update Ready"),
    versionMeta,
    statusBadge: tr("空闲可切换", "Ready to Switch"),
    detail: tr("{version} · 空闲可切换", "{version} · Idle & ready", { version: versionTag }),
    explanation: tr(
      "当前无进行中任务，可随时重启切换至新版本。",
      "No active tasks right now. Restart anytime to switch to the new version.",
    ),
    footerHint: "",
    activeItems,
    tooltip,
    applyLabel: tr("立即更新重启", "Update & Restart"),
    applyTooltip: tr("立即重启并切换到已暂存的新版本", "Restart now and switch to the staged version"),
    drainLabel: tr("空闲时更新", "Update When Idle"),
    showDrainButton: false,
    draining: false,
  };
}
