import { invoke } from "@tauri-apps/api/core";
import type {
  RuntimeInstallJob,
  RuntimePreset,
} from "../../packages/agent/protocol.ts";
import {
  RUNTIME_CATALOG_BY_PRESET,
  type RuntimeCatalogEntry,
} from "../../packages/agent/runtime-catalog.ts";
import { formatShortVersion } from "./runtime-install-presentation.ts";

export interface RuntimeInstallRequestItem {
  entry: RuntimeCatalogEntry;
  fromVersion?: string;
  targetVersion?: string;
  action?: "install" | "upgrade";
}

export interface RuntimeInstallResultItem {
  entry: RuntimeCatalogEntry;
  fromVersion?: string;
  targetVersion?: string;
  job: RuntimeInstallJob;
}

export interface RuntimeInstallNotificationPayload {
  id: string;
  title: string;
  subtitle?: string;
  body: string;
  target: { section: "settings"; settingsPage: "runtimes"; openRuntimeInstallModal?: boolean };
}

export interface RuntimeInstallSnapshot {
  activeJob: RuntimeInstallJob | null;
  activeEntry: RuntimeCatalogEntry | null;
  activeFromVersion?: string;
  activeTargetVersion?: string;
  queue: readonly RuntimeInstallRequestItem[];
  results: readonly RuntimeInstallResultItem[];
  batchIndex: number;
  batchTotal: number;
  modalOpen: boolean;
  backgrounded: boolean;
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

export interface RuntimeInstallManager {
  getSnapshot: () => RuntimeInstallSnapshot;
  subscribe: (listener: () => void) => () => void;
  startOrEnqueue: (
    items: readonly RuntimeInstallRequestItem[],
    options?: { openModal?: boolean },
  ) => Promise<void>;
  minimizeToBackground: () => void;
  openModal: () => void;
  closeModal: () => void;
  dismissBackgroundSummary: () => void;
  cancelCurrent: () => Promise<void>;
  retryFailed: () => Promise<void>;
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

const INITIAL_SNAPSHOT: RuntimeInstallSnapshot = {
  activeJob: null,
  activeEntry: null,
  queue: [],
  results: [],
  batchIndex: 0,
  batchTotal: 0,
  modalOpen: false,
  backgrounded: false,
  completionSeq: 0,
  lastCompletedJob: null,
};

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
  return snapshot.queue.some((item) => item.entry.preset === preset);
}

export function findFailedResultForPreset(
  snapshot: RuntimeInstallSnapshot,
  preset: RuntimePreset,
): RuntimeInstallResultItem | undefined {
  if (snapshot.activeJob?.status === "running") return undefined;
  return snapshot.results.find(
    (item) => item.entry.preset === preset && item.job.status === "failed",
  );
}

export function isBackgroundBannerVisible(snapshot: RuntimeInstallSnapshot): boolean {
  if (snapshot.modalOpen || !snapshot.activeJob || !snapshot.activeEntry) return false;
  if (snapshot.activeJob.status === "running") return true;
  if (snapshot.backgrounded && snapshot.activeJob.status !== "cancelled") return true;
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

  const target = {
    section: "settings" as const,
    settingsPage: "runtimes" as const,
    openRuntimeInstallModal: true,
  };
  const lastJob = snapshot.results[snapshot.results.length - 1]!.job;

  if (!summary.isBatch) {
    const item = snapshot.results[0]!;
    const isUpgrade = item.job.action === "upgrade";
    const name = item.entry.shortName;
    if (item.job.status === "succeeded") {
      const fromVer = formatShortVersion(item.fromVersion);
      const finalVer = formatShortVersion(item.job.detectedVersion) ?? formatShortVersion(item.targetVersion);
      const subtitle = fromVer && finalVer && fromVer !== finalVer
        ? `v${fromVer} → v${finalVer}`
        : finalVer
          ? `v${finalVer}`
          : undefined;
      return {
        id: `rt-install:${item.job.jobId}`,
        title: isUpgrade ? `${name} 已更新` : `${name} 安装完成`,
        ...(subtitle ? { subtitle } : {}),
        body: isUpgrade ? "后台更新已完成并就绪，点击查看详情" : "后台安装已完成，点击查看状态",
        target,
      };
    }
    return {
      id: `rt-install:${item.job.jobId}`,
      title: isUpgrade ? `${name} 更新失败` : `${name} 安装失败`,
      body: item.job.error || "点击查看终端输出并重试",
      target,
    };
  }

  const names = snapshot.results.map((item) => item.entry.shortName);
  const failedNames = summary.failedItems.map((item) => item.entry.shortName);
  const verb = summary.allInstalls ? "安装" : "更新";

  if (summary.failed === 0) {
    return {
      id: `rt-batch:${lastJob.jobId}`,
      title: `已${verb} ${summary.succeeded} 款执行引擎`,
      subtitle: names.join("、"),
      body: `后台${verb}已全部完成，点击查看详情`,
      target,
    };
  }

  return {
    id: `rt-batch:${lastJob.jobId}`,
    title: summary.succeeded > 0
      ? `引擎${verb}完成（${summary.failed} 项失败）`
      : `${summary.failed} 款引擎${verb}失败`,
    subtitle: failedNames.join("、"),
    body: "点击查看终端输出并重试失败项",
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

  const startPolling = (jobId: string) => {
    stopPolling();
    pollTimer = setInterval(() => {
      if (pollInFlight) return;
      if (state.activeJob?.jobId !== jobId || state.activeJob.status !== "running") {
        stopPolling();
        return;
      }
      pollInFlight = true;
      void rpc<RuntimeInstallJob | null>("runtime_install_status", { jobId })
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
    if (!prev.activeEntry) return prev.results;
    const alreadyRecorded = prev.results.some((item) => item.job.jobId === finishedJob.jobId);
    if (alreadyRecorded) {
      return prev.results.map((item) => (
        item.job.jobId === finishedJob.jobId ? { ...item, job: finishedJob } : item
      ));
    }
    return [
      ...prev.results,
      {
        entry: prev.activeEntry,
        fromVersion: prev.activeFromVersion,
        targetVersion: prev.activeTargetVersion,
        job: finishedJob,
      },
    ];
  };

  const fireCompletionNotificationIfNeeded = (snapshot: RuntimeInstallSnapshot) => {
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
        // If user cancelled while minimized in background, clear cleanly.
        if (!prev.modalOpen) {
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
    const action: "install" | "upgrade" = item.action ?? "upgrade";
    const placeholderJob: RuntimeInstallJob = {
      jobId: `starting:${item.entry.preset}:${token}`,
      preset: item.entry.preset,
      providerId: item.entry.id,
      name: item.entry.shortName,
      action,
      manager: item.entry.packageSpec?.manager ?? "npm",
      commandLine: item.entry.installHint,
      status: "running",
      logs: [],
      startedAt,
    };

    setState((prev) => ({
      ...prev,
      activeJob: placeholderJob,
      activeEntry: item.entry,
      activeFromVersion: item.fromVersion,
      activeTargetVersion: item.targetVersion,
    }));

    try {
      const started = await rpc<RuntimeInstallJob>("runtime_install_start", {
        preset: item.entry.preset,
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
        jobId: `failed:${item.entry.preset}:${token}`,
        preset: item.entry.preset,
        providerId: item.entry.id,
        name: item.entry.shortName,
        action,
        manager: item.entry.packageSpec?.manager ?? "npm",
        commandLine: item.entry.installHint,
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
    startOptions?: { openModal?: boolean },
  ) => {
    if (items.length === 0) return;

    // Deduplicate incoming items by preset
    const uniqueIncoming: RuntimeInstallRequestItem[] = [];
    const seen = new Set<RuntimePreset>();
    for (const item of items) {
      if (seen.has(item.entry.preset)) continue;
      seen.add(item.entry.preset);
      uniqueIncoming.push(item);
    }
    if (uniqueIncoming.length === 0) return;

    if (state.activeJob?.status === "running") {
      const activePreset = state.activeEntry?.preset;
      const queuedPresets = new Set(state.queue.map((q) => q.entry.preset));
      const toAppend = uniqueIncoming.filter(
        (item) => item.entry.preset !== activePreset && !queuedPresets.has(item.entry.preset),
      );
      if (toAppend.length === 0) {
        if (startOptions?.openModal) {
          setState((prev) => (prev.modalOpen ? prev : { ...prev, modalOpen: true }));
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
    const shouldOpenModal = startOptions?.openModal ?? true;
    setState((prev) => ({
      ...prev,
      activeJob: null,
      activeEntry: first!.entry,
      activeFromVersion: first!.fromVersion,
      activeTargetVersion: first!.targetVersion,
      queue: rest,
      results: [],
      batchIndex: 1,
      batchTotal: uniqueIncoming.length,
      modalOpen: shouldOpenModal,
      backgrounded: !shouldOpenModal,
    }));

    await launchItem(first!);
  };

  const minimizeToBackground = () => {
    if (state.activeJob?.status !== "running") return;
    setState((prev) => ({
      ...prev,
      modalOpen: false,
      backgrounded: true,
    }));
  };

  const openModal = () => {
    if (!state.activeJob || !state.activeEntry) return;
    setState((prev) => (prev.modalOpen ? prev : { ...prev, modalOpen: true }));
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
    stopPolling();

    if (currentJob.jobId.startsWith("starting:")) {
      cancelledStartToken = startToken;
      const cancelledJob: RuntimeInstallJob = {
        ...currentJob,
        status: "cancelled",
        finishedAt: now(),
        logs: [...currentJob.logs, "已取消安装。"],
      };
      handleTerminalJob(cancelledJob);
      return;
    }

    setState((prev) => ({ ...prev, queue: [] }));
    try {
      const cancelled = await rpc<RuntimeInstallJob | null>("runtime_install_cancel", {
        jobId: currentJob.jobId,
      });
      const finalJob: RuntimeInstallJob = cancelled ?? {
        ...currentJob,
        status: "cancelled",
        finishedAt: now(),
      };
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
    const failedOrCancelled = state.results.filter(
      (item) => item.job.status === "failed" || item.job.status === "cancelled",
    );
    if (failedOrCancelled.length > 0) {
      await startOrEnqueue(
        failedOrCancelled.map((item) => ({
          entry: item.entry,
          fromVersion: item.fromVersion,
          targetVersion: item.targetVersion,
          action: item.job.action,
        })),
        { openModal: true },
      );
      return;
    }
    if (state.activeEntry) {
      await startOrEnqueue(
        [
          {
            entry: state.activeEntry,
            fromVersion: state.activeFromVersion,
            targetVersion: state.activeTargetVersion,
            action: state.activeJob?.action,
          },
        ],
        { openModal: true },
      );
    }
  };

  const getSnapshot = () => state;

  const hydrateFromBackend = async () => {
    if (hydrated) return;
    hydrated = true;
    if (getSnapshot().activeJob?.status === "running") return;
    try {
      const jobs = await rpc<RuntimeInstallJob[]>("runtime_install_list", { activeOnly: true });
      const running = Array.isArray(jobs)
        ? jobs.find((job) => job.status === "running")
        : undefined;
      if (!running) return;
      if (getSnapshot().activeJob?.status === "running") return;
      const entry = RUNTIME_CATALOG_BY_PRESET.get(running.preset);
      if (!entry) return;
      setState((prev) => ({
        ...prev,
        activeJob: running,
        activeEntry: entry,
        activeFromVersion: undefined,
        activeTargetVersion: undefined,
        queue: [],
        results: [],
        batchIndex: 1,
        batchTotal: 1,
        modalOpen: false,
        backgrounded: true,
      }));
      startPolling(running.jobId);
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
    minimizeToBackground,
    openModal,
    closeModal,
    dismissBackgroundSummary,
    cancelCurrent,
    retryFailed,
    hydrateFromBackend,
    dispose,
  };
}

export const runtimeInstallManager = createRuntimeInstallManager();
