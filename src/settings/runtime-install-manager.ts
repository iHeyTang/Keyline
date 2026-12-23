import { invoke } from "@tauri-apps/api/core";
import type {
  ConnectorSidecarInstallManager,
  ExternalConnectorPlatform,
  PluginSidecarInstallJob,
  RuntimeInstallJob,
  RuntimePreset,
} from "../../packages/agent/protocol.ts";
import {
  RUNTIME_CATALOG_BY_PRESET,
  type RuntimeCatalogEntry,
} from "../../packages/agent/runtime-catalog.ts";
import { tr } from "../shared/i18n.ts";
import { formatShortVersion } from "./runtime-install-presentation.ts";

export interface ConnectorSidecarInstallTarget {
  slug: string;
  platform?: ExternalConnectorPlatform;
  name: string;
  shortName: string;
  command: string;
  manager: ConnectorSidecarInstallManager;
  packageName: string;
  iconDataUrl?: string;
  description?: string;
}

export interface RuntimeInstallRequestItem {
  entry?: RuntimeCatalogEntry;
  sidecar?: ConnectorSidecarInstallTarget;
  fromVersion?: string;
  targetVersion?: string;
  action?: "install" | "upgrade";
  retryWithMirrorFromJobId?: string;
}

export interface RuntimeInstallResultItem {
  entry?: RuntimeCatalogEntry;
  sidecar?: ConnectorSidecarInstallTarget;
  fromVersion?: string;
  targetVersion?: string;
  job: RuntimeInstallJob;
}

export interface RuntimeInstallNotificationPayload {
  id: string;
  title: string;
  subtitle?: string;
  body: string;
  target: {
    section: "settings";
    settingsPage: "runtimes" | "connections" | "plugins";
    openRuntimeInstallModal?: boolean;
  };
}

export interface RuntimeInstallSnapshot {
  activeJob: RuntimeInstallJob | null;
  activeEntry: RuntimeCatalogEntry | null;
  activeSidecar: ConnectorSidecarInstallTarget | null;
  activeFromVersion?: string;
  activeTargetVersion?: string;
  queue: readonly RuntimeInstallRequestItem[];
  results: readonly RuntimeInstallResultItem[];
  batchIndex: number;
  batchTotal: number;
  modalOpen: boolean;
  backgrounded: boolean;
  inlineHosted: boolean;
  completionSeq: number;
  lastCompletedJob: RuntimeInstallJob | null;
}

export type RuntimeInstallRpc = <T>(
  method: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export type RuntimeInstallNotify = (
  payload: RuntimeInstallNotificationPayload,
) => Promise<void> | void;

export interface RuntimeInstallManagerOptions {
  rpc?: RuntimeInstallRpc;
  notify?: RuntimeInstallNotify;
  pollIntervalMs?: number;
  now?: () => number;
}

export interface RuntimeInstallStartOptions {
  openModal?: boolean;
  /** When true, the caller renders an inline progress view (e.g. connector onboarding modal) until minimized to background. */
  inlineHosted?: boolean;
}

export interface RuntimeInstallManager {
  getSnapshot: () => RuntimeInstallSnapshot;
  subscribe: (listener: () => void) => () => void;
  startOrEnqueue: (
    items: readonly RuntimeInstallRequestItem[],
    options?: RuntimeInstallStartOptions,
  ) => Promise<void>;
  startSidecarInstall: (
    target: ConnectorSidecarInstallTarget,
    options?: RuntimeInstallStartOptions,
  ) => Promise<void>;
  minimizeToBackground: () => void;
  openModal: () => void;
  closeModal: () => void;
  dismissBackgroundSummary: () => void;
  cancelCurrent: () => Promise<void>;
  retryFailed: () => Promise<void>;
  retryWithMirror: (jobId: string, options?: RuntimeInstallStartOptions) => Promise<void>;
  hydrateFromBackend: () => Promise<void>;
  dispose: () => void;
}

function defaultWorkspaceRpc<T>(
  method: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function defaultDesktopNotify(payload: RuntimeInstallNotificationPayload): Promise<void> {
  return invoke<void>("desktop_notify", {
    id: payload.id,
    title: payload.title,
    ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
    body: payload.body,
    target: payload.target,
  }).catch(() => {});
}

function errorMessage(failure: unknown): string {
  if (failure instanceof Error) return failure.message;
  if (typeof failure === "string") return failure;
  return String(failure);
}

function requestItemKey(item: Pick<RuntimeInstallRequestItem, "entry" | "sidecar">): string {
  if (item.sidecar) return `sidecar:${item.sidecar.slug}`;
  if (item.entry) return `runtime:${item.entry.preset}`;
  return "";
}

export function installTargetDisplayName(item: {
  entry?: RuntimeCatalogEntry | null;
  sidecar?: ConnectorSidecarInstallTarget | null;
}): string {
  if (item.sidecar) {
    return `${item.sidecar.shortName} (${item.sidecar.command})`;
  }
  return item.entry?.shortName ?? "";
}

function normalizeSidecarInstallJob(
  job: PluginSidecarInstallJob,
  fallbackTarget?: ConnectorSidecarInstallTarget,
): RuntimeInstallJob {
  return {
    jobId: job.jobId,
    preset: "custom",
    providerId: `plugin-sidecar:${job.slug}`,
    name: job.command || fallbackTarget?.command || job.slug,
    action: "install",
    manager: job.manager,
    ...(job.installScope ? { installScope: job.installScope } : {}),
    commandLine: job.commandLine,
    status: job.status,
    logs: Array.isArray(job.logs) ? [...job.logs] : [],
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.npmFailure ? { npmFailure: job.npmFailure } : {}),
    ...(job.installedPath ? { installedPath: job.installedPath } : {}),
    ...(job.detectedVersion ? { detectedVersion: job.detectedVersion } : {}),
  };
}

function sidecarTargetFromJob(job: PluginSidecarInstallJob): ConnectorSidecarInstallTarget {
  return {
    slug: job.slug,
    ...(job.platform ? { platform: job.platform } : {}),
    name: job.pluginName || job.slug,
    shortName: job.pluginShortName || job.pluginName || job.slug,
    command: job.command,
    manager: job.manager,
    packageName: job.packageName,
    ...(job.iconDataUrl ? { iconDataUrl: job.iconDataUrl } : {}),
  };
}

const INITIAL_SNAPSHOT: RuntimeInstallSnapshot = {
  activeJob: null,
  activeEntry: null,
  activeSidecar: null,
  queue: [],
  results: [],
  batchIndex: 0,
  batchTotal: 0,
  modalOpen: false,
  backgrounded: false,
  inlineHosted: false,
  completionSeq: 0,
  lastCompletedJob: null,
};

export function hasActiveInstallTarget(snapshot: RuntimeInstallSnapshot): boolean {
  return Boolean(snapshot.activeJob && (snapshot.activeEntry || snapshot.activeSidecar));
}

export function isPresetRunning(
  snapshot: RuntimeInstallSnapshot,
  preset: RuntimePreset,
): boolean {
  return snapshot.activeJob?.status === "running" && snapshot.activeEntry?.preset === preset;
}

export function isPresetQueued(
  snapshot: RuntimeInstallSnapshot,
  preset: RuntimePreset,
): boolean {
  return snapshot.queue.some((item) => item.entry?.preset === preset);
}

export function findFailedResultForPreset(
  snapshot: RuntimeInstallSnapshot,
  preset: RuntimePreset,
): RuntimeInstallResultItem | undefined {
  if (snapshot.activeJob?.status === "running") return undefined;
  return snapshot.results.find(
    (item) => item.entry?.preset === preset && item.job.status === "failed",
  );
}

export function isSidecarRunning(
  snapshot: RuntimeInstallSnapshot,
  slug: string,
): boolean {
  return snapshot.activeJob?.status === "running" && snapshot.activeSidecar?.slug === slug;
}

export function isSidecarQueued(
  snapshot: RuntimeInstallSnapshot,
  slug: string,
): boolean {
  return snapshot.queue.some((item) => item.sidecar?.slug === slug);
}

export function findSidecarJob(
  snapshot: RuntimeInstallSnapshot,
  slug: string,
): RuntimeInstallJob | null {
  if (snapshot.activeSidecar?.slug === slug && snapshot.activeJob) {
    return snapshot.activeJob;
  }
  const recorded = [...snapshot.results].reverse().find((item) => item.sidecar?.slug === slug);
  return recorded?.job ?? null;
}

export function isBackgroundBannerVisible(snapshot: RuntimeInstallSnapshot): boolean {
  if (snapshot.modalOpen || !hasActiveInstallTarget(snapshot)) return false;
  if (snapshot.activeJob!.status === "running") {
    return snapshot.backgrounded || !snapshot.inlineHosted;
  }
  if (snapshot.backgrounded && snapshot.activeJob!.status !== "cancelled") return true;
  return false;
}

export function summarizeBatchResults(snapshot: RuntimeInstallSnapshot): {
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  isBatch: boolean;
  allUpgrades: boolean;
  allInstalls: boolean;
  failedItems: readonly RuntimeInstallResultItem[];
} {
  const results = snapshot.results;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let upgradeCount = 0;
  let installCount = 0;
  const failedItems: RuntimeInstallResultItem[] = [];
  for (const item of results) {
    if (item.job.status === "succeeded") succeeded += 1;
    else if (item.job.status === "failed") {
      failed += 1;
      failedItems.push(item);
    } else if (item.job.status === "cancelled") {
      cancelled += 1;
    }
    if (item.job.action === "upgrade") upgradeCount += 1;
    else installCount += 1;
  }
  return {
    total: results.length,
    succeeded,
    failed,
    cancelled,
    isBatch: snapshot.batchTotal > 1 || results.length > 1,
    allUpgrades: results.length > 0 && upgradeCount === results.length,
    allInstalls: results.length > 0 && installCount === results.length,
    failedItems,
  };
}

export function buildRuntimeInstallCompletionNotification(
  snapshot: RuntimeInstallSnapshot,
): RuntimeInstallNotificationPayload | null {
  if (snapshot.results.length === 0) return null;
  const summary = summarizeBatchResults(snapshot);
  if (summary.succeeded === 0 && summary.failed === 0) return null;

  const lastItem = snapshot.results[snapshot.results.length - 1]!;
  const lastJob = lastItem.job;
  const allSidecars = snapshot.results.every((item) => Boolean(item.sidecar));
  const hasConnectorSidecar = snapshot.results.some((item) => Boolean(item.sidecar?.platform));
  const target = {
    section: "settings" as const,
    settingsPage: allSidecars
      ? (hasConnectorSidecar ? ("connections" as const) : ("plugins" as const))
      : ("runtimes" as const),
    openRuntimeInstallModal: true,
  };

  if (!summary.isBatch) {
    const item = snapshot.results[0]!;
    const isUpgrade = item.job.action === "upgrade";
    const name = installTargetDisplayName(item);
    if (item.job.status === "succeeded") {
      const fromVer = formatShortVersion(item.fromVersion);
      const finalVer = formatShortVersion(item.job.detectedVersion) ?? formatShortVersion(item.targetVersion);
      const subtitle = fromVer && finalVer && fromVer !== finalVer
        ? `v${fromVer} → v${finalVer}`
        : finalVer
          ? `v${finalVer}`
          : item.sidecar?.packageName;
      return {
        id: `rt-install:${item.job.jobId}`,
        title: isUpgrade
          ? tr("{name} 已更新", "{name} updated", { name })
          : tr("{name} 安装完成", "{name} installed", { name }),
        ...(subtitle ? { subtitle } : {}),
        body: item.sidecar
          ? (item.sidecar.platform
            ? tr("后台安装已完成，点击继续扫码接入", "Background installation finished. Click to continue QR setup.")
            : tr("后台安装已完成，点击查看插件状态", "Background installation finished. Click to view plugin status."))
          : (isUpgrade
            ? tr("后台更新已完成并就绪，点击查看详情", "Background update finished and ready. Click to view details.")
            : tr("后台安装已完成，点击查看状态", "Background installation finished. Click to view status.")),
        target,
      };
    }
    return {
      id: `rt-install:${item.job.jobId}`,
      title: isUpgrade
        ? tr("{name} 更新失败", "{name} update failed", { name })
        : tr("{name} 安装失败", "{name} install failed", { name }),
      body: item.job.error || tr("点击查看终端输出并重试", "Click to view terminal output and retry."),
      target,
    };
  }

  const names = snapshot.results.map((item) => installTargetDisplayName(item));
  const failedNames = summary.failedItems.map((item) => installTargetDisplayName(item));
  const sep = tr("、", ", ");

  if (summary.failed === 0) {
    const title = allSidecars
      ? (summary.allInstalls
        ? tr(
            "已安装 {count} 款插件依赖",
            summary.succeeded === 1 ? "Installed {count} plugin dependency" : "Installed {count} plugin dependencies",
            { count: summary.succeeded },
          )
        : tr(
            "已更新 {count} 款插件依赖",
            summary.succeeded === 1 ? "Updated {count} plugin dependency" : "Updated {count} plugin dependencies",
            { count: summary.succeeded },
          ))
      : (summary.allInstalls
        ? tr(
            "已安装 {count} 款执行引擎",
            summary.succeeded === 1 ? "Installed {count} runtime" : "Installed {count} runtimes",
            { count: summary.succeeded },
          )
        : tr(
            "已更新 {count} 款执行引擎",
            summary.succeeded === 1 ? "Updated {count} runtime" : "Updated {count} runtimes",
            { count: summary.succeeded },
          ));
    return {
      id: `rt-batch:${lastJob.jobId}`,
      title,
      subtitle: names.join(sep),
      body: summary.allInstalls
        ? tr("后台安装已全部完成，点击查看详情", "All background installations finished. Click to view details.")
        : tr("后台更新已全部完成，点击查看详情", "All background updates finished. Click to view details."),
      target,
    };
  }

  const title = summary.succeeded > 0
    ? (allSidecars
      ? (summary.allInstalls
        ? tr("插件依赖安装完成（{failed} 项失败）", "Plugin dependency install finished ({failed} failed)", { failed: summary.failed })
        : tr("插件依赖更新完成（{failed} 项失败）", "Plugin dependency update finished ({failed} failed)", { failed: summary.failed }))
      : (summary.allInstalls
        ? tr("引擎安装完成（{failed} 项失败）", "Runtime install finished ({failed} failed)", { failed: summary.failed })
        : tr("引擎更新完成（{failed} 项失败）", "Runtime update finished ({failed} failed)", { failed: summary.failed })))
    : (allSidecars
      ? (summary.allInstalls
        ? tr(
            "{failed} 款插件依赖安装失败",
            summary.failed === 1 ? "{failed} plugin dependency failed to install" : "{failed} plugin dependencies failed to install",
            { failed: summary.failed },
          )
        : tr(
            "{failed} 款插件依赖更新失败",
            summary.failed === 1 ? "{failed} plugin dependency failed to update" : "{failed} plugin dependencies failed to update",
            { failed: summary.failed },
          ))
      : (summary.allInstalls
        ? tr(
            "{failed} 款引擎安装失败",
            summary.failed === 1 ? "{failed} runtime failed to install" : "{failed} runtimes failed to install",
            { failed: summary.failed },
          )
        : tr(
            "{failed} 款引擎更新失败",
            summary.failed === 1 ? "{failed} runtime failed to update" : "{failed} runtimes failed to update",
            { failed: summary.failed },
          )));

  return {
    id: `rt-batch:${lastJob.jobId}`,
    title,
    subtitle: failedNames.join(sep),
    body: tr("点击查看终端输出并重试失败项", "Click to view terminal output and retry failed items."),
    target,
  };
}

export function createRuntimeInstallManager(
  options: RuntimeInstallManagerOptions = {},
): RuntimeInstallManager {
  const rpc: RuntimeInstallRpc = options.rpc ?? defaultWorkspaceRpc;
  const notify: RuntimeInstallNotify = options.notify ?? defaultDesktopNotify;
  const pollIntervalMs = options.pollIntervalMs ?? 600;
  const now = options.now ?? (() => Date.now());

  let state: RuntimeInstallSnapshot = INITIAL_SNAPSHOT;
  const listeners = new Set<() => void>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let startToken = 0;
  let cancelledStartToken = 0;
  let hydrated = false;

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (updater: (prev: RuntimeInstallSnapshot) => RuntimeInstallSnapshot) => {
    const next = updater(state);
    if (next === state) return;
    state = next;
    emit();
  };

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollInFlight = false;
  };

  const startPolling = (jobId: string, sidecarTarget?: ConnectorSidecarInstallTarget) => {
    stopPolling();
    pollTimer = setInterval(() => {
      if (pollInFlight) return;
      if (state.activeJob?.jobId !== jobId || state.activeJob.status !== "running") {
        stopPolling();
        return;
      }
      pollInFlight = true;
      const pollPromise: Promise<RuntimeInstallJob | null> = sidecarTarget
        ? rpc<{ job?: PluginSidecarInstallJob } | null>("plugin_sidecar_status", {
          slug: sidecarTarget.slug,
        }).then((snap) => (snap?.job ? normalizeSidecarInstallJob(snap.job, sidecarTarget) : null))
        : rpc<RuntimeInstallJob | null>("runtime_install_status", { jobId });

      void pollPromise
        .then((latest) => {
          pollInFlight = false;
          if (!latest) return;
          if (state.activeJob?.jobId !== jobId) return;
          if (latest.status === "running") {
            setState((prev) => ({
              ...prev,
              activeJob: latest,
            }));
            return;
          }
          handleTerminalJob(latest);
        })
        .catch(() => {
          pollInFlight = false;
        });
    }, pollIntervalMs);
  };

  const recordCompletedResult = (
    prev: RuntimeInstallSnapshot,
    finishedJob: RuntimeInstallJob,
  ): readonly RuntimeInstallResultItem[] => {
    if (!prev.activeEntry && !prev.activeSidecar) return prev.results;
    const alreadyRecorded = prev.results.some((item) => item.job.jobId === finishedJob.jobId);
    if (alreadyRecorded) {
      return prev.results.map((item) => (
        item.job.jobId === finishedJob.jobId ? { ...item, job: finishedJob } : item
      ));
    }
    return [
      ...prev.results,
      {
        ...(prev.activeEntry ? { entry: prev.activeEntry } : {}),
        ...(prev.activeSidecar ? { sidecar: prev.activeSidecar } : {}),
        fromVersion: prev.activeFromVersion,
        targetVersion: prev.activeTargetVersion,
        job: finishedJob,
      },
    ];
  };

  const fireCompletionNotificationIfNeeded = (snapshot: RuntimeInstallSnapshot) => {
    if (snapshot.inlineHosted && !snapshot.backgrounded) return;
    const payload = buildRuntimeInstallCompletionNotification(snapshot);
    if (!payload) return;
    try {
      const maybePromise = notify(payload);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => {});
      }
    } catch {
      // ignore notification failures
    }
  };

  const handleTerminalJob = (finishedJob: RuntimeInstallJob) => {
    stopPolling();
    let nextQueueItem: RuntimeInstallRequestItem | undefined;
    let shouldNotify = false;

    setState((prev) => {
      const nextResults = recordCompletedResult(prev, finishedJob);
      const nextCompletionSeq = prev.completionSeq + 1;

      if (finishedJob.status === "cancelled") {
        // If user cancelled while minimized in background (not inline-hosted), clear cleanly.
        if (!prev.modalOpen && !prev.inlineHosted) {
          return {
            ...INITIAL_SNAPSHOT,
            completionSeq: nextCompletionSeq,
            lastCompletedJob: finishedJob,
          };
        }
        return {
          ...prev,
          activeJob: finishedJob,
          queue: [],
          results: nextResults,
          batchTotal: Math.max(1, nextResults.length),
          completionSeq: nextCompletionSeq,
          lastCompletedJob: finishedJob,
        };
      }

      if (prev.queue.length > 0) {
        const [head, ...rest] = prev.queue;
        nextQueueItem = head;
        return {
          ...prev,
          activeJob: finishedJob,
          queue: rest,
          results: nextResults,
          batchIndex: prev.batchIndex + 1,
          completionSeq: nextCompletionSeq,
          lastCompletedJob: finishedJob,
        };
      }

      shouldNotify = true;
      return {
        ...prev,
        activeJob: finishedJob,
        results: nextResults,
        completionSeq: nextCompletionSeq,
        lastCompletedJob: finishedJob,
      };
    });

    if (nextQueueItem) {
      void launchItem(nextQueueItem);
    } else if (shouldNotify) {
      fireCompletionNotificationIfNeeded(state);
    }
  };

  const launchItem = async (item: RuntimeInstallRequestItem) => {
    const token = ++startToken;
    const startedAt = now();
    const retryWithMirrorFromJobId = item.retryWithMirrorFromJobId;
    const retryArgs = retryWithMirrorFromJobId ? { retryWithMirrorFromJobId } : {};

    if (item.sidecar) {
      const sidecar = item.sidecar;
      const placeholderJob: RuntimeInstallJob = {
        jobId: `starting:sidecar:${sidecar.slug}:${token}`,
        preset: "custom",
        providerId: `plugin-sidecar:${sidecar.slug}`,
        name: sidecar.command,
        action: "install",
        manager: sidecar.manager,
        installScope: sidecar.manager === "npm" ? "managed" : undefined,
        commandLine: sidecar.manager === "npm"
          ? `npm install --prefix ${tr("<Keyline 插件隔离目录>", "<Keyline plugin isolated directory>")} ${sidecar.packageName}@latest`
          : `${sidecar.manager} install ${sidecar.packageName}`,
        status: "running",
        logs: [],
        startedAt,
      };

      setState((prev) => ({
        ...prev,
        activeJob: placeholderJob,
        activeEntry: null,
        activeSidecar: sidecar,
        activeFromVersion: undefined,
        activeTargetVersion: undefined,
      }));

      try {
        const startedRaw = await rpc<PluginSidecarInstallJob>("plugin_sidecar_install", {
          slug: sidecar.slug,
          ...retryArgs,
        });
        const started = normalizeSidecarInstallJob(startedRaw, sidecar);

        if (cancelledStartToken === token || startToken !== token) {
          if (started.status === "running") {
            void rpc("plugin_sidecar_install_cancel", { slug: sidecar.slug }).catch(() => {});
          }
          return;
        }

        if (started.status !== "running") {
          setState((prev) => ({ ...prev, activeJob: started }));
          handleTerminalJob(started);
          return;
        }

        setState((prev) => ({ ...prev, activeJob: started }));
        startPolling(started.jobId, sidecar);
      } catch (failure) {
        if (cancelledStartToken === token || startToken !== token) return;
        const failedJob: RuntimeInstallJob = {
          ...placeholderJob,
          jobId: `failed:sidecar:${sidecar.slug}:${token}`,
          status: "failed",
          finishedAt: now(),
          error: errorMessage(failure),
        };
        setState((prev) => ({ ...prev, activeJob: failedJob }));
        handleTerminalJob(failedJob);
      }
      return;
    }

    const entry = item.entry;
    if (!entry) return;
    const action: "install" | "upgrade" = item.action ?? "upgrade";
    const placeholderJob: RuntimeInstallJob = {
      jobId: `starting:${entry.preset}:${token}`,
      preset: entry.preset,
      providerId: entry.id,
      name: entry.shortName,
      action,
      manager: entry.packageSpec?.manager ?? "npm",
      commandLine: entry.installHint,
      status: "running",
      logs: [],
      startedAt,
    };

    setState((prev) => ({
      ...prev,
      activeJob: placeholderJob,
      activeEntry: entry,
      activeSidecar: null,
      activeFromVersion: item.fromVersion,
      activeTargetVersion: item.targetVersion,
    }));

    try {
      const started = await rpc<RuntimeInstallJob>("runtime_install_start", {
        preset: entry.preset,
        ...retryArgs,
      });

      if (cancelledStartToken === token || startToken !== token) {
        if (started.status === "running") {
          void rpc("runtime_install_cancel", { jobId: started.jobId }).catch(() => {});
        }
        return;
      }

      if (started.status !== "running") {
        setState((prev) => ({
          ...prev,
          activeJob: started,
        }));
        handleTerminalJob(started);
        return;
      }

      setState((prev) => ({
        ...prev,
        activeJob: started,
      }));
      startPolling(started.jobId);
    } catch (failure) {
      if (cancelledStartToken === token || startToken !== token) return;
      const failedJob: RuntimeInstallJob = {
        jobId: `failed:${entry.preset}:${token}`,
        preset: entry.preset,
        providerId: entry.id,
        name: entry.shortName,
        action,
        manager: entry.packageSpec?.manager ?? "npm",
        commandLine: entry.installHint,
        status: "failed",
        logs: [],
        startedAt,
        finishedAt: now(),
        error: errorMessage(failure),
      };
      setState((prev) => ({
        ...prev,
        activeJob: failedJob,
      }));
      handleTerminalJob(failedJob);
    }
  };

  const startOrEnqueue = async (
    items: readonly RuntimeInstallRequestItem[],
    startOptions?: RuntimeInstallStartOptions,
  ) => {
    if (items.length === 0) return;

    const uniqueIncoming: RuntimeInstallRequestItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const key = requestItemKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      uniqueIncoming.push(item);
    }
    if (uniqueIncoming.length === 0) return;

    if (state.activeJob?.status === "running") {
      const activeKey = requestItemKey({
        entry: state.activeEntry ?? undefined,
        sidecar: state.activeSidecar ?? undefined,
      });
      const queuedKeys = new Set(state.queue.map((q) => requestItemKey(q)));
      const toAppend = uniqueIncoming.filter((item) => {
        const key = requestItemKey(item);
        return key !== activeKey && !queuedKeys.has(key);
      });
      if (toAppend.length === 0) {
        if (startOptions?.openModal) {
          setState((prev) => (prev.modalOpen ? prev : { ...prev, modalOpen: true, inlineHosted: false }));
        } else if (startOptions?.inlineHosted && activeKey === requestItemKey(uniqueIncoming[0]!)) {
          setState((prev) => ({ ...prev, modalOpen: false, inlineHosted: true, backgrounded: false }));
        }
        return;
      }
      setState((prev) => ({
        ...prev,
        queue: [...prev.queue, ...toAppend],
        batchTotal: Math.max(prev.batchTotal, prev.batchIndex) + toAppend.length,
      }));
      return;
    }

    const [first, ...rest] = uniqueIncoming;
    const inlineHosted = Boolean(startOptions?.inlineHosted);
    const shouldOpenModal = inlineHosted ? false : (startOptions?.openModal ?? true);
    setState((prev) => ({
      ...prev,
      activeJob: null,
      activeEntry: first!.entry ?? null,
      activeSidecar: first!.sidecar ?? null,
      activeFromVersion: first!.fromVersion,
      activeTargetVersion: first!.targetVersion,
      queue: rest,
      results: [],
      batchIndex: 1,
      batchTotal: uniqueIncoming.length,
      modalOpen: shouldOpenModal,
      backgrounded: !shouldOpenModal && !inlineHosted,
      inlineHosted,
    }));

    await launchItem(first!);
  };

  const startSidecarInstall = async (
    target: ConnectorSidecarInstallTarget,
    startOptions?: RuntimeInstallStartOptions,
  ) => {
    await startOrEnqueue([{ sidecar: target, action: "install" }], startOptions);
  };

  const minimizeToBackground = () => {
    if (state.activeJob?.status !== "running") return;
    setState((prev) => ({
      ...prev,
      modalOpen: false,
      backgrounded: true,
      inlineHosted: false,
    }));
  };

  const openModal = () => {
    if (!hasActiveInstallTarget(state)) return;
    setState((prev) => (prev.modalOpen && !prev.inlineHosted ? prev : { ...prev, modalOpen: true, inlineHosted: false }));
  };

  const closeModal = () => {
    if (state.activeJob?.status === "running") {
      minimizeToBackground();
      return;
    }
    setState((prev) => ({
      ...INITIAL_SNAPSHOT,
      completionSeq: prev.completionSeq,
      lastCompletedJob: prev.lastCompletedJob,
    }));
  };

  const dismissBackgroundSummary = () => {
    if (state.activeJob?.status === "running") return;
    setState((prev) => ({
      ...INITIAL_SNAPSHOT,
      completionSeq: prev.completionSeq,
      lastCompletedJob: prev.lastCompletedJob,
    }));
  };

  const cancelCurrent = async () => {
    if (!state.activeJob || state.activeJob.status !== "running") {
      setState((prev) => ({ ...prev, queue: [] }));
      return;
    }

    const currentJob = state.activeJob;
    const currentSidecar = state.activeSidecar;
    stopPolling();

    if (currentJob.jobId.startsWith("starting:")) {
      cancelledStartToken = startToken;
      const cancelledJob: RuntimeInstallJob = {
        ...currentJob,
        status: "cancelled",
        finishedAt: now(),
        logs: [...currentJob.logs, tr("已取消安装。", "Installation cancelled.")],
      };
      handleTerminalJob(cancelledJob);
      return;
    }

    setState((prev) => ({ ...prev, queue: [] }));
    try {
      let finalJob: RuntimeInstallJob;
      if (currentSidecar) {
        const cancelled = await rpc<PluginSidecarInstallJob | null>("plugin_sidecar_install_cancel", {
          slug: currentSidecar.slug,
        });
        finalJob = cancelled
          ? normalizeSidecarInstallJob(cancelled, currentSidecar)
          : { ...currentJob, status: "cancelled", finishedAt: now() };
      } else {
        const cancelled = await rpc<RuntimeInstallJob | null>("runtime_install_cancel", {
          jobId: currentJob.jobId,
        });
        finalJob = cancelled ?? {
          ...currentJob,
          status: "cancelled",
          finishedAt: now(),
        };
      }
      handleTerminalJob(finalJob);
    } catch {
      const finalJob: RuntimeInstallJob = {
        ...currentJob,
        status: "cancelled",
        finishedAt: now(),
      };
      handleTerminalJob(finalJob);
    }
  };

  const retryFailed = async () => {
    if (state.activeJob?.status === "running") return;
    const retryOpts: RuntimeInstallStartOptions = state.inlineHosted
      ? { openModal: false, inlineHosted: true }
      : { openModal: true };
    const failedOrCancelled = state.results.filter(
      (item) => item.job.status === "failed" || item.job.status === "cancelled",
    );
    if (failedOrCancelled.length > 0) {
      await startOrEnqueue(
        failedOrCancelled.map((item) => ({
          ...(item.entry ? { entry: item.entry } : {}),
          ...(item.sidecar ? { sidecar: item.sidecar } : {}),
          fromVersion: item.fromVersion,
          targetVersion: item.targetVersion,
          action: item.job.action,
        })),
        retryOpts,
      );
      return;
    }
    if (state.activeEntry || state.activeSidecar) {
      await startOrEnqueue(
        [
          {
            ...(state.activeEntry ? { entry: state.activeEntry } : {}),
            ...(state.activeSidecar ? { sidecar: state.activeSidecar } : {}),
            fromVersion: state.activeFromVersion,
            targetVersion: state.activeTargetVersion,
            action: state.activeJob?.action,
          },
        ],
        retryOpts,
      );
    }
  };

  const retryWithMirror = async (jobId: string, options?: RuntimeInstallStartOptions) => {
    if (state.activeJob?.status === "running") return;
    const item = state.results.find(({ job }) => job.jobId === jobId);
    if (!item || item.job.status !== "failed" || item.job.npmFailure?.mirrorRetry !== true) return;

    const inlineHosted = options?.inlineHosted ?? state.inlineHosted;
    const modalOpen = !inlineHosted && (options?.openModal ?? true);
    setState((prev) => ({
      ...prev,
      results: prev.results.filter(({ job }) => job.jobId !== jobId),
      batchIndex: 1,
      batchTotal: 1,
      modalOpen,
      backgrounded: !modalOpen && !inlineHosted,
      inlineHosted,
    }));
    await launchItem({
      entry: item.entry,
      sidecar: item.sidecar,
      fromVersion: item.fromVersion,
      targetVersion: item.targetVersion,
      action: item.job.action,
      retryWithMirrorFromJobId: jobId,
    });
  };

  const getSnapshot = () => state;

  const hydrateFromBackend = async () => {
    if (hydrated) return;
    hydrated = true;
    if (getSnapshot().activeJob?.status === "running") return;
    try {
      const [runtimeJobs, sidecarJobs] = await Promise.all([
        rpc<RuntimeInstallJob[]>("runtime_install_list", { activeOnly: true }),
        rpc<PluginSidecarInstallJob[]>("plugin_sidecar_install_list", { activeOnly: true }).catch(() => []),
      ]);
      if (getSnapshot().activeJob?.status === "running") return;

      const runningRuntime = Array.isArray(runtimeJobs)
        ? runtimeJobs.find((job) => job.status === "running")
        : undefined;
      if (runningRuntime) {
        const entry = RUNTIME_CATALOG_BY_PRESET.get(runningRuntime.preset);
        if (entry) {
          setState((prev) => ({
            ...prev,
            activeJob: runningRuntime,
            activeEntry: entry,
            activeSidecar: null,
            activeFromVersion: undefined,
            activeTargetVersion: undefined,
            queue: [],
            results: [],
            batchIndex: 1,
            batchTotal: 1,
            modalOpen: false,
            backgrounded: true,
            inlineHosted: false,
          }));
          startPolling(runningRuntime.jobId);
          return;
        }
      }

      const runningSidecar = Array.isArray(sidecarJobs)
        ? sidecarJobs.find((job) => job.status === "running")
        : undefined;
      if (runningSidecar) {
        const target = sidecarTargetFromJob(runningSidecar);
        const normalized = normalizeSidecarInstallJob(runningSidecar, target);
        setState((prev) => ({
          ...prev,
          activeJob: normalized,
          activeEntry: null,
          activeSidecar: target,
          activeFromVersion: undefined,
          activeTargetVersion: undefined,
          queue: [],
          results: [],
          batchIndex: 1,
          batchTotal: 1,
          modalOpen: false,
          backgrounded: true,
          inlineHosted: false,
        }));
        startPolling(normalized.jobId, target);
      }
    } catch {
      // Non-fatal: older sidecar or offline during startup
      hydrated = false;
    }
  };

  const dispose = () => {
    stopPolling();
    listeners.clear();
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    startOrEnqueue,
    startSidecarInstall,
    minimizeToBackground,
    openModal,
    closeModal,
    dismissBackgroundSummary,
    cancelCurrent,
    retryFailed,
    retryWithMirror,
    hydrateFromBackend,
    dispose,
  };
}

export const runtimeInstallManager = createRuntimeInstallManager();
