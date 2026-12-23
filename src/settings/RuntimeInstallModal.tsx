import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type { ExternalConnectorPlatform, RuntimeAuthStateInfo } from "../../packages/agent/protocol.ts";
import type { RuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { makeExtensionMonogramSvg } from "../shared/connector-extension-ui";
import { useI18n } from "../shared/i18n";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import {
  hasActiveInstallTarget,
  installTargetDisplayName,
  isBackgroundBannerVisible,
  runtimeInstallManager,
  summarizeBatchResults,
  type ConnectorSidecarInstallTarget,
  type RuntimeInstallResultItem,
} from "./runtime-install-manager";
import {
  channelShortLabel,
  deriveInstallStageLabel,
  extractLatestActivityLine,
  formatElapsedClock,
  formatInstallDuration,
  formatShortVersion,
  shortenHomePath,
} from "./runtime-install-presentation";
import "../../packages/ui/modal.css";
import "./agent-runtime-settings.css";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

export interface RuntimeInstallModalProps {
  onRequestLogin?: (entry: RuntimeCatalogEntry, providerId: string) => void;
  onRequestConnectorConnect?: (platform: ExternalConnectorPlatform) => void;
}

function renderInstallTargetIcon(
  entry: RuntimeCatalogEntry | null | undefined,
  sidecar: ConnectorSidecarInstallTarget | null | undefined,
  size: number,
) {
  if (sidecar) {
    return (
      <img
        src={sidecar.iconDataUrl || makeExtensionMonogramSvg(sidecar.shortName || sidecar.command)}
        alt=""
        width={size}
        height={size}
        draggable={false}
        style={{ borderRadius: Math.max(4, Math.round(size * 0.24)), objectFit: "cover", display: "block" }}
      />
    );
  }
  if (entry) {
    return (
      <RuntimeEngineIcon
        provider={{
          id: entry.id,
          preset: entry.preset,
          kind: entry.kind,
          name: entry.name,
          command: entry.command,
        }}
        size={size}
      />
    );
  }
  return null;
}

export function RuntimeInstallModal({ onRequestLogin, onRequestConnectorConnect }: RuntimeInstallModalProps) {
  const { tr, isEn } = useI18n();
  const windows = usePlatformCapabilities().platform === "windows";
  const snapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );

  const [logsOpen, setLogsOpen] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [copiedKey, setCopiedKey] = useState("");
  const [selectedBatchJobId, setSelectedBatchJobId] = useState<string | null>(null);
  const [needsLoginForJobId, setNeedsLoginForJobId] = useState<string | null>(null);

  const userToggledLogsRef = useRef(false);
  const backdropDownRef = useRef(false);
  const logsRef = useRef<HTMLPreElement>(null);

  const job = snapshot.activeJob;
  const entry = snapshot.activeEntry;
  const sidecar = snapshot.activeSidecar;
  const hasTarget = hasActiveInstallTarget(snapshot);
  const open = Boolean(snapshot.modalOpen && hasTarget);
  const isRunning = job?.status === "running";
  const batchSummary = summarizeBatchResults(snapshot);
  const showBatchCompletedView = Boolean(
    open && !isRunning && snapshot.results.length > 1,
  );

  const selectedBatchItem: RuntimeInstallResultItem | undefined = showBatchCompletedView
    ? (snapshot.results.find((item) => item.job.jobId === selectedBatchJobId)
      ?? batchSummary.failedItems[0]
      ?? snapshot.results[snapshot.results.length - 1])
    : undefined;

  const displayedJob = selectedBatchItem?.job ?? job;
  const displayedTargetName = selectedBatchItem
    ? installTargetDisplayName(selectedBatchItem)
    : installTargetDisplayName({ entry, sidecar });
  const activeTargetName = installTargetDisplayName({ entry, sidecar });

  // Reset log toggle state when switching to a brand new job or opening batch summary
  useEffect(() => {
    if (!open) return;
    userToggledLogsRef.current = false;
    setSelectedBatchJobId(null);
  }, [open, job?.jobId]);

  // Smooth elapsed timer while modal is open and job is running
  useEffect(() => {
    if (!open || !isRunning) return;
    setClockNow(Date.now());
    const timer = window.setInterval(() => {
      setClockNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, isRunning, job?.jobId]);

  // Auto-expand terminal logs on failure unless user manually toggled
  useEffect(() => {
    if (!open || userToggledLogsRef.current) return;
    if (showBatchCompletedView) {
      if (batchSummary.failed > 0) {
        setLogsOpen(true);
      } else {
        setLogsOpen(false);
      }
      return;
    }
    if (!job) return;
    if (job.status === "failed") {
      setLogsOpen(true);
    } else if (job.status === "succeeded" || job.status === "running") {
      setLogsOpen(false);
    }
  }, [open, job?.jobId, job?.status, showBatchCompletedView, batchSummary.failed]);

  // Auto-scroll live logs
  useEffect(() => {
    if (!logsOpen) return;
    const el = logsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [displayedJob?.logs.length, logsOpen]);

  // Check whether a newly installed/updated single engine still needs login authorization
  useEffect(() => {
    if (!open || showBatchCompletedView || !job || !entry) {
      setNeedsLoginForJobId(null);
      return;
    }
    if (job.status !== "succeeded" || !entry.authSpec) {
      setNeedsLoginForJobId(null);
      return;
    }
    let cancelled = false;
    void workspaceRpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { force: false })
      .then((auths) => {
        if (cancelled) return;
        const found = auths.find((item) => item.providerId === job.providerId);
        setNeedsLoginForJobId(found?.status === "authenticated" ? null : job.jobId);
      })
      .catch(() => {
        if (!cancelled) setNeedsLoginForJobId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, showBatchCompletedView, job?.jobId, job?.status, job?.providerId, entry]);

  function copyText(key: string, text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? "" : cur));
      }, 1600);
    }).catch(() => {});
  }

  const isUpgrade = job?.action === "upgrade";
  const detectedShort = formatShortVersion(job?.detectedVersion);
  const fromVer = formatShortVersion(snapshot.activeFromVersion);
  const targetVer = formatShortVersion(snapshot.activeTargetVersion);
  const finalVer = detectedShort ?? (job?.status === "succeeded" ? targetVer : undefined);
  const showVersionArrow = Boolean(
    fromVer
    && ((job?.status === "running" && targetVer && targetVer !== fromVer)
      || (job?.status === "succeeded" && finalVer && finalVer !== fromVer)),
  );
  const versionDisplayTo = job?.status === "succeeded" ? finalVer : targetVer;
  const singleVersion = finalVer ?? targetVer ?? fromVer;
  const elapsedMs = job
    ? Math.max(0, (job.finishedAt ?? clockNow) - job.startedAt)
    : 0;
  const latestActivity = job ? extractLatestActivityLine(job.logs) : undefined;
  const stageLabel = job ? deriveInstallStageLabel(job) : "";
  const channelLabel = job ? channelShortLabel(job.manager) : "";
  const shortPath = job?.installedPath ? shortenHomePath(job.installedPath) : "";
  const batchTotal = snapshot.batchTotal;
  const batchIndex = snapshot.batchIndex;
  const fullLogsText = displayedJob && displayedJob.logs.length > 0
    ? displayedJob.logs.join("\n")
    : "";
  const logLineCount = displayedJob?.logs.length ?? 0;
  const installCanLoginNext = Boolean(
    !showBatchCompletedView
    && job?.status === "succeeded"
    && entry?.authSpec
    && needsLoginForJobId === job.jobId
    && onRequestLogin,
  );
  const installCanConnectNext = Boolean(
    !showBatchCompletedView
    && job?.status === "succeeded"
    && sidecar?.platform
    && onRequestConnectorConnect,
  );

  const batchTotalElapsedMs = showBatchCompletedView && snapshot.results.length > 0
    ? Math.max(
      0,
      Math.max(...snapshot.results.map((r) => r.job.finishedAt ?? r.job.startedAt))
        - Math.min(...snapshot.results.map((r) => r.job.startedAt)),
    )
    : 0;

  const batchHeroStatus: "succeeded" | "failed" | "cancelled" = batchSummary.failed > 0
    ? "failed"
    : batchSummary.succeeded > 0
      ? "succeeded"
      : "cancelled";

  return (
    <Modal
      open={open}
      className="rt-sheet-modal rt-install-modal"
      onPointerDown={(event) => {
        backdropDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropDownRef.current && event.target === event.currentTarget) {
          runtimeInstallManager.closeModal();
        }
        backdropDownRef.current = false;
      }}
      title={job && hasTarget ? (
        showBatchCompletedView ? (
          <span className="rt-install-hero">
            <span className="rt-install-hero-icon" data-status={batchHeroStatus}>
              {batchHeroStatus === "succeeded" ? (
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="var(--keyline-status-success, #22c55e)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4.5 10.4 8.3 14.2 15.6 6.4" />
                </svg>
              ) : batchHeroStatus === "failed" ? (
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="var(--keyline-status-error, #ef4444)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M10 6.2v4.6M10 14h.01" />
                </svg>
              ) : (
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M6 10h8" />
                </svg>
              )}
            </span>
            <span className="rt-install-hero-copy">
              <span className="rt-install-hero-title">
                {batchSummary.failed === 0
                  ? (batchSummary.allInstalls
                    ? tr(
                      "已安装 {count} 项组件",
                      batchSummary.succeeded === 1 ? "Installed {count} component" : "Installed {count} components",
                      { count: batchSummary.succeeded },
                    )
                    : tr(
                      "已更新 {count} 项组件",
                      batchSummary.succeeded === 1 ? "Updated {count} component" : "Updated {count} components",
                      { count: batchSummary.succeeded },
                    ))
                  : batchSummary.succeeded > 0
                    ? (batchSummary.allInstalls
                      ? tr("安装完成（{failed} 项失败）", "Installation complete ({failed} failed)", {
                        failed: batchSummary.failed,
                      })
                      : tr("更新完成（{failed} 项失败）", "Update complete ({failed} failed)", {
                        failed: batchSummary.failed,
                      }))
                    : (batchSummary.allInstalls
                      ? tr(
                        "{failed} 项安装失败",
                        batchSummary.failed === 1 ? "{failed} installation failed" : "{failed} installations failed",
                        { failed: batchSummary.failed },
                      )
                      : tr(
                        "{failed} 项更新失败",
                        batchSummary.failed === 1 ? "{failed} update failed" : "{failed} updates failed",
                        { failed: batchSummary.failed },
                      ))}
              </span>
              <span className="rt-install-hero-meta">
                {batchSummary.succeeded > 0 && (
                  <span className="rt-install-chip" data-tone="ok">
                    {tr("{count} 项成功", "{count} succeeded", { count: batchSummary.succeeded })}
                  </span>
                )}
                {batchSummary.failed > 0 && (
                  <span className="rt-install-chip" data-tone="error">
                    {tr("{count} 项失败", "{count} failed", { count: batchSummary.failed })}
                  </span>
                )}
                {batchTotalElapsedMs > 0 && (
                  <span className="rt-install-chip rt-install-chip-mono">
                    {tr("耗时 {duration}", "Duration {duration}", { duration: formatInstallDuration(batchTotalElapsedMs) })}
                  </span>
                )}
              </span>
            </span>
          </span>
        ) : (
          <span className="rt-install-hero">
            <span className="rt-install-hero-icon" data-status={job.status}>
              {job.status === "running" && (
                <svg className="rt-install-orbit" viewBox="0 0 44 44" aria-hidden="true">
                  <circle className="rt-install-orbit-track" cx="22" cy="22" r="20.5" />
                  <circle className="rt-install-orbit-arc" cx="22" cy="22" r="20.5" />
                </svg>
              )}
              {renderInstallTargetIcon(entry, sidecar, 22)}
              {job.status === "succeeded" && (
                <span className="rt-install-hero-badge" data-tone="ok" aria-hidden="true">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.5 6.3 5 8.8 9.7 3.6" />
                  </svg>
                </span>
              )}
              {job.status === "failed" && (
                <span className="rt-install-hero-badge" data-tone="error" aria-hidden="true">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M6 3.2v3.3M6 8.8h.01" />
                  </svg>
                </span>
              )}
              {job.status === "cancelled" && (
                <span className="rt-install-hero-badge" data-tone="muted" aria-hidden="true">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M3.5 6h5" />
                  </svg>
                </span>
              )}
            </span>
            <span className="rt-install-hero-copy">
              <span className="rt-install-hero-title">
                {job.status === "running"
                  ? (isUpgrade
                    ? tr("正在更新 {name}", "Updating {name}", { name: activeTargetName })
                    : tr("正在安装 {name}", "Installing {name}", { name: activeTargetName }))
                  : job.status === "succeeded"
                    ? (isUpgrade
                      ? tr("{name} 已更新", "{name} updated", { name: activeTargetName })
                      : tr("{name} 安装完成", "{name} installed", { name: activeTargetName }))
                    : job.status === "cancelled"
                      ? (isUpgrade
                        ? tr("已取消 {name} 更新", "Cancelled {name} update", { name: activeTargetName })
                        : tr("已取消 {name} 安装", "Cancelled {name} installation", { name: activeTargetName }))
                      : (isUpgrade
                        ? tr("{name} 更新失败", "Failed to update {name}", { name: activeTargetName })
                        : tr("{name} 安装失败", "Failed to install {name}", { name: activeTargetName }))}
              </span>
              <span className="rt-install-hero-meta">
                {showVersionArrow && fromVer && versionDisplayTo ? (
                  <span
                    className="rt-install-chip rt-install-chip-mono"
                    data-tone={job.status === "succeeded" ? "ok" : "accent"}
                  >
                    v{fromVer} → v{versionDisplayTo}
                  </span>
                ) : singleVersion ? (
                  <span
                    className="rt-install-chip rt-install-chip-mono"
                    data-tone={job.status === "succeeded" ? "ok" : undefined}
                  >
                    v{singleVersion}
                  </span>
                ) : null}
                <span
                  className="rt-install-chip"
                  title={job.manager === "script" ? entry?.packageSpec?.scriptUrl : sidecar?.packageName}
                >
                  {sidecar ? `${channelLabel} · ${sidecar.packageName}` : channelLabel}
                </span>
                {job.installScope === "managed" && (
                  <span
                    className="rt-install-chip"
                    title={sidecar
                      ? tr(
                        "安装于插件私有隔离目录（免 sudo，卸载时可一并清理）",
                        "Installed in an isolated plugin directory (no sudo required; cleaned up on uninstall)",
                      )
                      : tr(
                        "全局目录无写入权限，已自动安装到 Keyline 托管目录（免 sudo）",
                        "Global directory is not writable; automatically installed to Keyline's managed directory (no sudo required)",
                      )}
                  >
                    {sidecar ? tr("插件隔离目录", "Isolated Plugin Dir") : tr("托管目录", "Managed Dir")}
                  </span>
                )}
                {batchTotal > 1 && (
                  <span className="rt-install-chip" data-tone="accent">
                    {tr("第 {current} / {total} 项", "{current} / {total}", {
                      current: Math.min(batchIndex, batchTotal),
                      total: batchTotal,
                    })}
                  </span>
                )}
              </span>
            </span>
          </span>
        )
      ) : ""}
      onCancel={() => runtimeInstallManager.closeModal()}
      actions={job && hasTarget ? (
        <>
          <button
            type="button"
            className="rt-install-log-toggle"
            aria-expanded={logsOpen}
            data-open={logsOpen || undefined}
            onClick={() => {
              userToggledLogsRef.current = true;
              setLogsOpen((prev) => !prev);
            }}
          >
            <svg className="rt-install-log-chev" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
            </svg>
            <span>
              {logsOpen
                ? tr("收起输出", "Hide Output")
                : showBatchCompletedView && displayedTargetName
                  ? tr("终端输出 · {name}", "Terminal Output · {name}", { name: displayedTargetName })
                  : tr("终端输出", "Terminal Output")}
            </span>
            {logLineCount > 1 && (
              <span className="rt-install-log-count">{logLineCount}</span>
            )}
          </button>
          <div className="rt-path-modal-spacer" />
          {!isRunning && displayedJob?.status === "failed" && displayedJob.npmFailure?.mirrorRetry === true && (
            <Button variant="text" onClick={() => { void runtimeInstallManager.retryWithMirror(displayedJob.jobId); }}>
              {tr("用国内镜像重试", "Retry with China npm mirror")}
            </Button>
          )}
          {job.status === "running" ? (
            <>
              <Button
                variant="text"
                onClick={() => { void runtimeInstallManager.cancelCurrent(); }}
              >
                {tr("取消", "Cancel")}
              </Button>
              <Button
                variant="filled"
                className="rt-sheet-primary-btn"
                onClick={() => runtimeInstallManager.minimizeToBackground()}
              >
                {isUpgrade ? tr("后台更新", "Update in Background") : tr("后台安装", "Install in Background")}
              </Button>
            </>
          ) : showBatchCompletedView ? (
            batchSummary.failed > 0 ? (
              <>
                <Button variant="text" onClick={() => runtimeInstallManager.closeModal()}>
                  {tr("关闭", "Close")}
                </Button>
                <Button
                  variant="filled"
                  className="rt-sheet-primary-btn"
                  onClick={() => { void runtimeInstallManager.retryFailed(); }}
                >
                  {batchSummary.failed === 1
                    ? tr("重试失败项", "Retry Failed")
                    : tr("重试失败项 ({count})", "Retry Failed ({count})", { count: batchSummary.failed })}
                </Button>
              </>
            ) : (
              <Button
                variant="filled"
                className="rt-sheet-primary-btn"
                onClick={() => runtimeInstallManager.closeModal()}
              >
                {tr("完成", "Done")}
              </Button>
            )
          ) : job.status === "succeeded" ? (
            installCanLoginNext && entry ? (
              <>
                <Button variant="text" onClick={() => runtimeInstallManager.closeModal()}>
                  {tr("稍后", "Later")}
                </Button>
                <Button
                  variant="filled"
                  className="rt-sheet-primary-btn"
                  onClick={() => {
                    const entryToLogin = entry;
                    const providerId = job.providerId;
                    runtimeInstallManager.closeModal();
                    onRequestLogin?.(entryToLogin, providerId);
                  }}
                >
                  {tr("立即登录", "Sign In Now")}
                </Button>
              </>
            ) : installCanConnectNext && sidecar?.platform ? (
              <>
                <Button variant="text" onClick={() => runtimeInstallManager.closeModal()}>
                  {tr("稍后", "Later")}
                </Button>
                <Button
                  variant="filled"
                  className="rt-sheet-primary-btn"
                  onClick={() => {
                    const targetPlatform = sidecar.platform!;
                    runtimeInstallManager.closeModal();
                    onRequestConnectorConnect?.(targetPlatform);
                  }}
                >
                  {tr("立即接入", "Connect Now")}
                </Button>
              </>
            ) : (
              <Button
                variant="filled"
                className="rt-sheet-primary-btn"
                onClick={() => runtimeInstallManager.closeModal()}
              >
                {tr("完成", "Done")}
              </Button>
            )
          ) : (
            <>
              <Button variant="text" onClick={() => runtimeInstallManager.closeModal()}>
                {tr("关闭", "Close")}
              </Button>
              <Button
                variant="filled"
                className="rt-sheet-primary-btn"
                onClick={() => { void runtimeInstallManager.retryFailed(); }}
              >
                {tr("重试", "Retry")}
              </Button>
            </>
          )}
        </>
      ) : undefined}
    >
      {job && displayedJob && (
        <div className="rt-install-body">
          {job.status === "running" && (
            <>
              <div className="rt-install-progress-card">
                <div className="rt-install-progress-head">
                  <span className="rt-install-stage">{stageLabel}</span>
                  <span className="rt-install-elapsed" aria-label={tr("已用时间", "Elapsed time")}>
                    {formatElapsedClock(elapsedMs)}
                  </span>
                </div>
                <div className="rt-install-progress-track" role="progressbar" aria-label={stageLabel}>
                  <div className="rt-install-progress-fill" />
                </div>
                {latestActivity && (
                  <div className="rt-install-live-line" title={latestActivity}>
                    <span className="rt-install-live-dot" aria-hidden="true" />
                    <span className="rt-install-live-text">{latestActivity}</span>
                  </div>
                )}
              </div>
              {snapshot.queue.length > 0 && (
                <div className="rt-install-queue-note">
                  <span className="rt-install-queue-label">{tr("接下来", "Up next")}</span>
                  <span className="rt-install-queue-names">
                    {snapshot.queue.map((item) => installTargetDisplayName(item)).join(isEn ? ", " : "、")}
                  </span>
                </div>
              )}
            </>
          )}

          {showBatchCompletedView && (
            <>
              <div className="rt-install-batch-list" role="listbox" aria-label={tr("批量更新结果", "Batch update results")}>
                {snapshot.results.map((item) => {
                  const isSelected = selectedBatchItem?.job.jobId === item.job.jobId;
                  const itemFrom = formatShortVersion(item.fromVersion);
                  const itemTo = formatShortVersion(item.job.detectedVersion)
                    ?? (item.job.status === "succeeded" ? formatShortVersion(item.targetVersion) : undefined);
                  const itemVerText = item.job.status === "succeeded"
                    ? (itemFrom && itemTo && itemFrom !== itemTo
                      ? `v${itemFrom} → v${itemTo}`
                      : itemTo
                        ? `v${itemTo}`
                        : item.job.action === "upgrade" ? tr("已更新", "Updated") : tr("已安装", "Installed"))
                    : item.job.status === "failed"
                      ? tr("失败", "Failed")
                      : tr("已取消", "Cancelled");
                  return (
                    <button
                      key={item.job.jobId}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className="rt-install-batch-row"
                      data-selected={isSelected || undefined}
                      data-status={item.job.status}
                      onClick={() => setSelectedBatchJobId(item.job.jobId)}
                    >
                      {renderInstallTargetIcon(item.entry, item.sidecar, 16)}
                      <span className="rt-install-batch-name">{installTargetDisplayName(item)}</span>
                      <span className="rt-install-batch-meta">{itemVerText}</span>
                      <span className="rt-install-batch-dot" data-status={item.job.status} aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
              {selectedBatchItem?.job.status === "failed" && selectedBatchItem.job.error && (
                <div className="rt-install-callout" data-tone="error" role="alert">
                  <svg className="rt-install-callout-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="8" cy="8" r="6.2" />
                    <path d="M8 5.1v3.3M8 10.9h.01" />
                  </svg>
                  <span>{selectedBatchItem.job.error}</span>
                </div>
              )}
            </>
          )}

          {!showBatchCompletedView && job.status === "succeeded" && (
            <div className="rt-install-summary-card">
              <div className="rt-install-kv">
                <span className="rt-install-k">{tr("状态", "Status")}</span>
                <span className="rt-install-v rt-install-v-status">
                  <span className="rt-ready-dot" aria-hidden="true" />
                  <span>
                    {installCanLoginNext
                      ? tr("已安装，等待登录授权", "Installed, waiting for sign-in")
                      : installCanConnectNext
                        ? tr("已安装，点击下方立即扫码接入", "Installed, click below to scan and connect")
                        : tr("已就绪", "Ready")}
                  </span>
                </span>
              </div>
              {(showVersionArrow || singleVersion) && (
                <div className="rt-install-kv">
                  <span className="rt-install-k">{tr("版本", "Version")}</span>
                  <span className="rt-install-v rt-install-v-mono">
                    {showVersionArrow && fromVer && finalVer ? (
                      <>
                        <span className="rt-install-ver-old">v{fromVer}</span>
                        <span className="rt-install-ver-arrow" aria-hidden="true">→</span>
                        <span className="rt-install-ver-new">v{finalVer}</span>
                      </>
                    ) : (
                      <span className="rt-install-ver-new">v{singleVersion}</span>
                    )}
                  </span>
                </div>
              )}
              <div className="rt-install-kv">
                <span className="rt-install-k">{tr("方式", "Method")}</span>
                <span className="rt-install-v">
                  {channelLabel}
                  {job.installScope === "managed"
                    ? (sidecar
                      ? tr(" · Keyline 插件隔离目录（免 sudo）", " · Keyline isolated plugin directory (no sudo)")
                      : tr(" · Keyline 托管目录（免 sudo）", " · Keyline managed directory (no sudo)"))
                    : ""}
                </span>
              </div>
              {shortPath && (
                <div className="rt-install-kv">
                  <span className="rt-install-k">{tr("位置", "Location")}</span>
                  <span className="rt-install-v rt-install-v-path">
                    <span className="rt-install-path-text" title={job.installedPath}>
                      {shortPath}
                    </span>
                    <button
                      type="button"
                      className="rt-install-copy-chip"
                      onClick={() => copyText("install-path", job.installedPath!)}
                    >
                      {copiedKey === "install-path" ? tr("已复制", "Copied") : tr("复制", "Copy")}
                    </button>
                  </span>
                </div>
              )}
              {job.finishedAt && (
                <div className="rt-install-kv">
                  <span className="rt-install-k">{tr("耗时", "Duration")}</span>
                  <span className="rt-install-v rt-install-v-mono">
                    {formatInstallDuration(elapsedMs)}
                  </span>
                </div>
              )}
            </div>
          )}

          {!showBatchCompletedView && job.status === "failed" && job.error && (
            <div className="rt-install-callout" data-tone="error" role="alert">
              <svg className="rt-install-callout-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="6.2" />
                <path d="M8 5.1v3.3M8 10.9h.01" />
              </svg>
              <span>{job.error}</span>
            </div>
          )}

          {!showBatchCompletedView && job.status === "cancelled" && (
            <div className="rt-install-callout" data-tone="muted" role="status">
              <svg className="rt-install-callout-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="6.2" />
                <path d="M5.4 8h5.2" />
              </svg>
              <span>
                {isUpgrade
                  ? tr("已中止本次更新，当前本机环境保持不变。", "Update aborted. Your local environment remains unchanged.")
                  : tr("已中止本次安装，当前本机环境保持不变。", "Installation aborted. Your local environment remains unchanged.")}
              </span>
            </div>
          )}

          {logsOpen && (
            <div className="rt-install-terminal">
              <div className="rt-install-terminal-head">
                <span className="rt-install-terminal-cmd" title={displayedJob.commandLine}>
                  {windows ? ">" : "$"} {displayedJob.commandLine}
                </span>
                {fullLogsText && (
                  <button
                    type="button"
                    className="rt-install-copy-chip"
                    onClick={() => copyText("install-logs", fullLogsText)}
                  >
                    {copiedKey === "install-logs" ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  </button>
                )}
              </div>
              <pre ref={logsRef} className="rt-install-terminal-body">
                {fullLogsText || tr("正在准备安装环境…", "Preparing installation environment…")}
              </pre>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

export function RuntimeBackgroundUpdateCard() {
  const { tr } = useI18n();
  const snapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const [clockNow, setClockNow] = useState(() => Date.now());

  const visible = isBackgroundBannerVisible(snapshot);
  const isRunning = snapshot.activeJob?.status === "running";

  useEffect(() => {
    if (!visible || !isRunning) return;
    setClockNow(Date.now());
    const timer = window.setInterval(() => {
      setClockNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [visible, isRunning, snapshot.activeJob?.jobId]);

  if (!visible || !snapshot.activeJob || (!snapshot.activeEntry && !snapshot.activeSidecar)) return null;

  const job = snapshot.activeJob;
  const targetName = installTargetDisplayName({ entry: snapshot.activeEntry, sidecar: snapshot.activeSidecar });
  const batchSummary = summarizeBatchResults(snapshot);
  const isUpgrade = job.action === "upgrade";
  const elapsedMs = Math.max(0, (job.finishedAt ?? clockNow) - job.startedAt);
  const elapsedClock = formatElapsedClock(elapsedMs);

  const visualState: "running" | "succeeded" | "failed" = isRunning
    ? "running"
    : (batchSummary.isBatch ? batchSummary.failed > 0 : job.status === "failed")
      ? "failed"
      : "succeeded";

  let title = "";
  let subtitle = "";

  if (visualState === "running") {
    title = isUpgrade
      ? tr("正在更新 {name}", "Updating {name}", { name: targetName })
      : tr("正在安装 {name}", "Installing {name}", { name: targetName });
    subtitle = snapshot.batchTotal > 1
      ? tr("第 {current}/{total} 项 · {elapsed}", "{current}/{total} · {elapsed}", {
        current: Math.min(snapshot.batchIndex, snapshot.batchTotal),
        total: snapshot.batchTotal,
        elapsed: elapsedClock,
      })
      : isUpgrade
        ? tr("后台更新中 · {elapsed}", "Updating in background · {elapsed}", { elapsed: elapsedClock })
        : tr("后台安装中 · {elapsed}", "Installing in background · {elapsed}", { elapsed: elapsedClock });
  } else if (visualState === "failed") {
    title = batchSummary.isBatch
      ? (batchSummary.allInstalls
        ? tr("组件安装失败 ({count})", "Component installation failed ({count})", { count: batchSummary.failed })
        : tr("组件更新失败 ({count})", "Component update failed ({count})", { count: batchSummary.failed }))
      : (isUpgrade
        ? tr("{name} 更新失败", "Failed to update {name}", { name: targetName })
        : tr("{name} 安装失败", "Failed to install {name}", { name: targetName }));
    subtitle = tr("点击查看输出并重试", "Click to view output and retry");
  } else if (batchSummary.isBatch) {
    title = batchSummary.allInstalls
      ? tr(
        "已安装 {count} 项组件",
        batchSummary.succeeded === 1 ? "Installed {count} component" : "Installed {count} components",
        { count: batchSummary.succeeded },
      )
      : tr(
        "已更新 {count} 项组件",
        batchSummary.succeeded === 1 ? "Updated {count} component" : "Updated {count} components",
        { count: batchSummary.succeeded },
      );
    subtitle = tr("后台已完成 · 点击查看", "Completed in background · Click to view");
  } else {
    const finalVer = formatShortVersion(job.detectedVersion)
      ?? formatShortVersion(snapshot.activeTargetVersion);
    title = isUpgrade
      ? tr("{name} 已更新", "{name} updated", { name: targetName })
      : tr("{name} 已安装", "{name} installed", { name: targetName });
    subtitle = finalVer
      ? tr("v{ver} · 点击查看", "v{ver} · Click to view", { ver: finalVer })
      : tr("后台已完成 · 点击查看", "Completed in background · Click to view");
  }

  return (
    <div
      className="rt-bg-card"
      data-state={visualState}
      role="status"
      aria-live="polite"
    >
      <button
        type="button"
        className="rt-bg-card-main"
        title={visualState === "running"
          ? tr("点击查看更新进度与终端输出", "Click to view update progress and terminal output")
          : tr("点击查看详情", "Click to view details")}
        onClick={() => runtimeInstallManager.openModal()}
      >
        <span className="rt-bg-card-icon" data-state={visualState} aria-hidden="true">
          {visualState === "running" ? (
            <svg className="rt-bg-spinner" width="15" height="15" viewBox="0 0 16 16">
              <circle className="rt-bg-spinner-track" cx="8" cy="8" r="6" />
              <circle className="rt-bg-spinner-arc" cx="8" cy="8" r="6" />
            </svg>
          ) : visualState === "succeeded" ? (
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="6.2" strokeWidth="1.4" />
              <path d="m5.3 8.2 1.8 1.8 3.6-3.8" />
            </svg>
          ) : (
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="6.2" strokeWidth="1.4" />
              <path d="M8 5v3.4M8 10.9h.01" />
            </svg>
          )}
        </span>
        <span className="rt-bg-card-copy">
          <span className="rt-bg-card-title">{title}</span>
          <span className="rt-bg-card-sub">{subtitle}</span>
        </span>
      </button>
      {visualState !== "running" && (
        <button
          type="button"
          className="rt-bg-card-dismiss"
          aria-label={tr("关闭引擎更新提示", "Dismiss runtime update notice")}
          title={tr("关闭提示", "Dismiss")}
          onClick={(event) => {
            event.stopPropagation();
            runtimeInstallManager.dismissBackgroundSummary();
          }}
        >
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m3 3 6 6M9 3 3 9" />
          </svg>
        </button>
      )}
      {visualState === "running" && (
        <span className="rt-bg-card-bar" aria-hidden="true">
          <span className="rt-bg-card-bar-fill" />
        </span>
      )}
    </div>
  );
}
