import { existsSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { dirname, resolve } from "node:path";
import { expandHomePath } from "./adapters.ts";
import type { ConnectorEventObservation } from "./types.ts";

const DEFAULT_MAX_CONCURRENT_PROBES = 8;
const DEFAULT_MAX_SEEN_CONNECTOR_EVENTS = 512;
const DEFAULT_FILE_DEBOUNCE_MS = 350;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

export type ConnectorEventListener = (obs: ConnectorEventObservation) => void | Promise<void>;

export interface SharedWebhookDispatchRequest {
  slugOrToken: string;
  payload: unknown;
  secretToken?: string;
  source?: string;
}

export type SharedWebhookHandler<TResult = unknown> = (
  request: SharedWebhookDispatchRequest,
) => Promise<TResult> | TResult;

export interface ConnectorEventSubscriptionOptions {
  /**
   * When true, deduplicate inbound events per-subscriber by `(endpointId, externalEventId)`.
   * Leave false for subscribers like SignalFlow that manage their own per-flow retry receipts.
   */
  deduplicate?: boolean;
  /**
   * When true, sync/async errors from this subscriber propagate out of `publishConnectorEvent`
   * so upstream inbox retry queues (e.g. ConnectorManager) can retry transient failures.
   */
  propagateErrors?: boolean;
}

export interface FileWatchSubscriptionInput {
  id: string;
  targetPath: string;
  recursive?: boolean;
  onChange?: () => void;
  onRawEvent?: (eventType: string, filename?: string) => void;
  onError?: () => void;
  debounceMs?: number;
}

export interface PeriodicTriggerJobOptions {
  id: string;
  intervalMs: number;
  initialDelayMs?: number;
  onTick: (now: number) => unknown;
}

export interface ExternalTriggerRuntimeHooks {
  acquire: () => () => void;
  start: () => void | Promise<void>;
  sync: () => void | Promise<void>;
  stop: () => void | Promise<void>;
  isRunning: () => boolean;
}

export interface ExternalTriggerRuntimeSpec {
  id: string;
  active: boolean;
  /** Optional host instance identity; changing it forces old lease release + fresh acquire/start. */
  instance?: unknown;
  hooks: ExternalTriggerRuntimeHooks;
}

export interface TriggerRuntimeDiagnostics {
  closed: boolean;
  periodicJobs: string[];
  watchedDirectories: number;
  fileSubscriptions: number;
  activeProbes: number;
  connectorSubscribers: number;
  webhookRoutes: string[];
  externalRuntimes: string[];
}

interface ConnectorSubscriberEntry {
  listener: ConnectorEventListener;
  deduplicate: boolean;
  propagateErrors: boolean;
  seenIds: string[];
  seenSet: Set<string>;
}

interface FileSubscription {
  id: string;
  dirPath: string;
  requestedRecursive: boolean;
  poolKey: string;
  onChange?: () => void;
  onRawEvent?: (eventType: string, filename?: string) => void;
  onError?: () => void;
  debounceMs: number;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

interface DirWatcherEntry {
  dirPath: string;
  recursive: boolean;
  inodeKey?: string;
  watcher: FSWatcher;
  subscribers: Set<string>;
}

interface PeriodicJobEntry {
  id: string;
  intervalMs: number;
  nextRunAt: number;
  running: boolean;
  onTick: (now: number) => unknown;
}

interface ExternalRuntimeEntry {
  instance?: unknown;
  hooks: ExternalTriggerRuntimeHooks;
  release: () => void;
  started: boolean;
  lastStartedAt: number;
}

function readDirInodeKey(dirPath: string): string | undefined {
  try {
    const st = statSync(dirPath, { bigint: true });
    if (!st.isDirectory()) return undefined;
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

function dirPoolKey(dirPath: string, recursive: boolean): string {
  return `${dirPath}\0${recursive ? "1" : "0"}`;
}

/**
 * Shared Trigger Runtime (Layer 1):
 * - Single adaptive master periodic scheduler for all polling/cron trigger consumers.
 * - Single connector inbound event bus with per-subscriber deduplication & error-propagation policy.
 * - Reference-counted fs.watch directory pool (shared across AsyncWakeup, SignalFlow, and FolderWatcher).
 * - Shared webhook route dispatch table.
 * - Shared inflight probe deduplication & global concurrency gate.
 * - Unified external plugin background runtime lease & health supervisor (e.g. GitHub watchers).
 */
export class SharedTriggerRuntime {
  private readonly maxConcurrentProbes: number;
  private readonly maxSeenConnectorEvents: number;
  private readonly connectorSubscribers = new Map<string, ConnectorSubscriberEntry>();
  private readonly webhookHandlers = new Map<string, SharedWebhookHandler>();
  private readonly directSeenConnectorEventIds: string[] = [];
  private readonly directSeenConnectorEventSet = new Set<string>();
  private readonly fileSubscriptions = new Map<string, FileSubscription>();
  private readonly dirWatchers = new Map<string, DirWatcherEntry>();
  private readonly inflightProbes = new Set<string>();
  private readonly periodicJobs = new Map<string, PeriodicJobEntry>();
  private readonly externalRuntimes = new Map<string, ExternalRuntimeEntry>();
  private schedulerTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(opts?: {
    maxConcurrentProbes?: number;
    maxSeenConnectorEvents?: number;
  }) {
    this.maxConcurrentProbes = Math.max(1, opts?.maxConcurrentProbes ?? DEFAULT_MAX_CONCURRENT_PROBES);
    this.maxSeenConnectorEvents = Math.max(64, opts?.maxSeenConnectorEvents ?? DEFAULT_MAX_SEEN_CONNECTOR_EVENTS);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeProbeCount(): number {
    return this.inflightProbes.size;
  }

  get watchedDirectoryCount(): number {
    return this.dirWatchers.size;
  }

  get periodicJobCount(): number {
    return this.periodicJobs.size;
  }

  get activeExternalRuntimeCount(): number {
    return this.externalRuntimes.size;
  }

  listPeriodicJobIds(): string[] {
    return [...this.periodicJobs.keys()];
  }

  listExternalRuntimeIds(): string[] {
    return [...this.externalRuntimes.keys()];
  }

  getDiagnostics(): TriggerRuntimeDiagnostics {
    return {
      closed: this.closed,
      periodicJobs: this.listPeriodicJobIds(),
      watchedDirectories: this.dirWatchers.size,
      fileSubscriptions: this.fileSubscriptions.size,
      activeProbes: this.inflightProbes.size,
      connectorSubscribers: this.connectorSubscribers.size,
      webhookRoutes: [...this.webhookHandlers.keys()],
      externalRuntimes: this.listExternalRuntimeIds(),
    };
  }

  isProbeInflight(key: string): boolean {
    return this.inflightProbes.has(key);
  }

  canStartProbe(key: string): boolean {
    if (this.closed) return false;
    if (this.inflightProbes.has(key)) return false;
    return this.inflightProbes.size < this.maxConcurrentProbes;
  }

  async runProbe<T>(key: string, fn: () => Promise<T>): Promise<{ started: true; value: T } | { started: false }> {
    if (this.closed || this.inflightProbes.has(key)) {
      return { started: false };
    }
    this.inflightProbes.add(key);
    try {
      const value = await fn();
      return { started: true, value };
    } finally {
      this.inflightProbes.delete(key);
    }
  }

  /**
   * Register a periodic trigger tick on the single shared Layer 1 scheduler loop.
   * Replaces independent per-module `setInterval` timers with one adaptive master timer.
   */
  registerPeriodicJob(opts: PeriodicTriggerJobOptions): () => void {
    if (this.closed) return () => {};
    const id = opts.id.trim();
    if (!id) throw new Error("Periodic trigger job id must be non-empty.");
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new Error(`Periodic trigger job "${id}" requires a positive finite intervalMs.`);
    }
    const intervalMs = Math.max(50, Math.round(opts.intervalMs));
    const delayMs = opts.initialDelayMs !== undefined && Number.isFinite(opts.initialDelayMs)
      ? Math.max(0, Math.round(opts.initialDelayMs))
      : intervalMs;
    const entry: PeriodicJobEntry = {
      id,
      intervalMs,
      nextRunAt: Date.now() + delayMs,
      running: false,
      onTick: opts.onTick,
    };
    this.periodicJobs.set(id, entry);
    this.armSchedulerTimer();
    return () => {
      if (this.periodicJobs.get(id) === entry) {
        this.periodicJobs.delete(id);
        this.armSchedulerTimer();
      }
    };
  }

  unregisterPeriodicJob(id: string): void {
    if (this.periodicJobs.delete(id)) {
      this.armSchedulerTimer();
    }
  }

  async tickPeriodicJobNow(id: string, now = Date.now()): Promise<boolean> {
    if (this.closed) return false;
    const job = this.periodicJobs.get(id);
    if (!job || job.running) return false;
    await this.executePeriodicJob(job, now);
    return true;
  }

  subscribeConnectorEvents(
    listenerId: string,
    listener: ConnectorEventListener,
    options?: ConnectorEventSubscriptionOptions,
  ): () => void {
    this.connectorSubscribers.set(listenerId, {
      listener,
      deduplicate: options?.deduplicate ?? true,
      propagateErrors: options?.propagateErrors ?? false,
      seenIds: [],
      seenSet: new Set<string>(),
    });
    return () => {
      this.connectorSubscribers.delete(listenerId);
    };
  }

  private recordDedupKey(
    seenIds: string[],
    seenSet: Set<string>,
    obs: Pick<ConnectorEventObservation, "endpointId" | "externalEventId">,
  ): boolean {
    const dedupKey = `${obs.endpointId}:${obs.externalEventId}`;
    if (seenSet.has(dedupKey)) return false;
    seenSet.add(dedupKey);
    seenIds.push(dedupKey);
    if (seenIds.length > this.maxSeenConnectorEvents) {
      const oldest = seenIds.shift();
      if (oldest) seenSet.delete(oldest);
    }
    return true;
  }

  /**
   * Publish an inbound connector event into the shared bus.
   * Each subscriber controls its own deduplication & error-propagation policy so retriable
   * inbox consumers (e.g. SignalFlow) can retry failed deliveries without causing duplicate
   * wakeups on already-satisfied deduplicated subscribers (e.g. AsyncWakeupManager).
   */
  async publishConnectorEvent(obs: ConnectorEventObservation): Promise<void> {
    if (this.closed) return;
    let propagatedError: unknown;
    let hasPropagatedError = false;
    const tasks: Array<Promise<void>> = [];

    for (const sub of this.connectorSubscribers.values()) {
      if (sub.deduplicate && !this.recordDedupKey(sub.seenIds, sub.seenSet, obs)) {
        continue;
      }
      try {
        const res = sub.listener(obs);
        if (res && typeof (res as Promise<void>).then === "function") {
          tasks.push(
            (res as Promise<void>).catch((err) => {
              if (sub.propagateErrors && !hasPropagatedError) {
                hasPropagatedError = true;
                propagatedError = err;
              }
            }),
          );
        }
      } catch (err) {
        if (sub.propagateErrors && !hasPropagatedError) {
          hasPropagatedError = true;
          propagatedError = err;
        }
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    if (hasPropagatedError) {
      throw propagatedError;
    }
  }

  /**
   * Deduplicate connector event IDs for direct (non-bus) callers. Returns true if the event is new.
   */
  markConnectorEventSeen(obs: Pick<ConnectorEventObservation, "endpointId" | "externalEventId">): boolean {
    return this.recordDedupKey(this.directSeenConnectorEventIds, this.directSeenConnectorEventSet, obs);
  }

  /**
   * Register a named webhook route consumer (e.g. "wakeup_signal" or "signal_flow")
   * on the shared Layer 1 runtime.
   */
  registerWebhookHandler<TResult = unknown>(
    routeKey: string,
    handler: SharedWebhookHandler<TResult>,
  ): () => void {
    this.webhookHandlers.set(routeKey, handler as SharedWebhookHandler);
    return () => {
      if (this.webhookHandlers.get(routeKey) === handler) {
        this.webhookHandlers.delete(routeKey);
      }
    };
  }

  async dispatchWebhook<TResult = unknown>(
    routeKey: string,
    request: SharedWebhookDispatchRequest,
  ): Promise<TResult | undefined> {
    if (this.closed) return undefined;
    const handler = this.webhookHandlers.get(routeKey);
    if (!handler) return undefined;
    return (await handler(request)) as TResult;
  }

  /**
   * Attach or update a single file/directory watch subscription in the shared fs.watch pool.
   */
  subscribeFile(prefix: string, item: FileWatchSubscriptionInput): boolean {
    if (this.closed) return false;
    const key = `${prefix}:${item.id}`;
    const dirToWatch = this.resolveWatchDir(item.targetPath);
    if (!dirToWatch) {
      this.removeFileSubscription(key);
      return false;
    }
    const requestedRecursive = Boolean(item.recursive);
    const nextDebounce = Math.max(50, item.debounceMs ?? DEFAULT_FILE_DEBOUNCE_MS);
    const existing = this.fileSubscriptions.get(key);
    if (existing && existing.dirPath === dirToWatch && existing.requestedRecursive === requestedRecursive) {
      const poolEntry = this.dirWatchers.get(existing.poolKey);
      if (poolEntry) {
        this.refreshDirWatcherIfReplaced(existing.poolKey, poolEntry);
      }
      if (this.dirWatchers.has(existing.poolKey) && this.fileSubscriptions.has(key)) {
        existing.onChange = item.onChange;
        existing.onRawEvent = item.onRawEvent;
        existing.onError = item.onError;
        existing.debounceMs = nextDebounce;
        return true;
      }
    }
    if (existing) {
      this.removeFileSubscription(key);
    }
    const attached = this.attachDirSubscriber(dirToWatch, requestedRecursive, key);
    if (!attached) return false;
    this.fileSubscriptions.set(key, {
      id: key,
      dirPath: dirToWatch,
      requestedRecursive,
      poolKey: attached,
      onChange: item.onChange,
      onRawEvent: item.onRawEvent,
      onError: item.onError,
      debounceMs: nextDebounce,
    });
    return true;
  }

  syncFileSubscriptions(
    prefix: string,
    desired: ReadonlyArray<FileWatchSubscriptionInput>,
  ): void {
    if (this.closed) return;
    const nextIds = new Set(desired.map((d) => `${prefix}:${d.id}`));

    for (const existingKey of [...this.fileSubscriptions.keys()]) {
      if (existingKey.startsWith(`${prefix}:`) && !nextIds.has(existingKey)) {
        this.removeFileSubscription(existingKey);
      }
    }

    for (const item of desired) {
      this.subscribeFile(prefix, item);
    }
  }

  unsubscribeFile(prefix: string, id: string): void {
    this.removeFileSubscription(`${prefix}:${id}`);
  }

  unsubscribeFilePrefix(prefix: string): void {
    for (const key of [...this.fileSubscriptions.keys()]) {
      if (key.startsWith(`${prefix}:`)) {
        this.removeFileSubscription(key);
      }
    }
  }

  /**
   * Reconcile external plugin background trigger runtimes (e.g. `keyline-github` for `github_watchers`).
   * Manages leases, starts stopped runtimes when active work exists, syncs running ones, and stops/releases idle ones.
   */
  syncExternalRuntimes(
    desired: ReadonlyArray<ExternalTriggerRuntimeSpec>,
    mode: "start" | "sync" = "sync",
  ): void {
    const desiredIds = new Set(desired.map((d) => d.id));
    for (const [id, entry] of [...this.externalRuntimes.entries()]) {
      if (desiredIds.has(id)) continue;
      this.externalRuntimes.delete(id);
      try { entry.release(); } catch { /* ignore */ }
    }
    if (this.closed) return;

    const now = Date.now();
    for (const spec of desired) {
      const existing = this.externalRuntimes.get(spec.id);
      if (spec.active) {
        const instanceChanged = Boolean(existing && existing.instance !== spec.instance);
        if (!existing || instanceChanged) {
          if (existing) {
            this.externalRuntimes.delete(spec.id);
            try { existing.release(); } catch { /* ignore */ }
          }
          const release = spec.hooks.acquire();
          const entry: ExternalRuntimeEntry = {
            instance: spec.instance,
            hooks: spec.hooks,
            release,
            started: true,
            lastStartedAt: now,
          };
          this.externalRuntimes.set(spec.id, entry);
          this.invokeExternalHook(() => spec.hooks.start());
        } else {
          existing.hooks = spec.hooks;
          const coldBootGrace = now - existing.lastStartedAt < 15_000;
          const needsStart = mode === "start" || !existing.started || (!spec.hooks.isRunning() && !coldBootGrace);
          existing.started = true;
          if (needsStart) existing.lastStartedAt = now;
          this.invokeExternalHook(() => (needsStart ? spec.hooks.start() : spec.hooks.sync()));
        }
      } else if (existing) {
        this.externalRuntimes.delete(spec.id);
        const stopHooks = existing.instance === spec.instance ? spec.hooks : existing.hooks;
        if (existing.started && stopHooks.isRunning()) {
          this.invokeExternalHook(() => stopHooks.stop());
        }
        try { existing.release(); } catch { /* ignore */ }
      }
    }
  }

  stop(): void {
    this.closed = true;
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.periodicJobs.clear();
    for (const sub of this.fileSubscriptions.values()) {
      if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
    }
    this.fileSubscriptions.clear();
    for (const entry of this.dirWatchers.values()) {
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
    this.dirWatchers.clear();
    // Release external runtime leases without forcing `runtime.stop` so planned restarts can preserve sidecars.
    for (const entry of this.externalRuntimes.values()) {
      try { entry.release(); } catch { /* ignore */ }
    }
    this.externalRuntimes.clear();
    this.connectorSubscribers.clear();
    this.webhookHandlers.clear();
  }

  private invokeExternalHook(fn: () => void | Promise<void>): void {
    try {
      const res = fn();
      if (res && typeof (res as Promise<void>).catch === "function") {
        void (res as Promise<void>).catch(() => {});
      }
    } catch {
      // Non-fatal plugin background runtime error
    }
  }

  private armSchedulerTimer(): void {
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.closed || this.periodicJobs.size === 0) return;

    let earliest = Number.POSITIVE_INFINITY;
    for (const job of this.periodicJobs.values()) {
      if (!job.running && job.nextRunAt < earliest) {
        earliest = job.nextRunAt;
      }
    }
    if (!Number.isFinite(earliest)) return;

    const delayMs = Math.max(10, Math.min(MAX_TIMEOUT_DELAY_MS, earliest - Date.now()));
    this.schedulerTimer = setTimeout(() => {
      this.schedulerTimer = null;
      this.runDuePeriodicJobs();
    }, delayMs);
    this.schedulerTimer.unref?.();
  }

  private runDuePeriodicJobs(now = Date.now()): void {
    if (this.closed) return;
    for (const job of [...this.periodicJobs.values()]) {
      if (this.closed) break;
      if (job.running || job.nextRunAt > now) continue;
      void this.executePeriodicJob(job, now);
    }
    this.armSchedulerTimer();
  }

  private async executePeriodicJob(job: PeriodicJobEntry, now: number): Promise<void> {
    if (this.closed || job.running || this.periodicJobs.get(job.id) !== job) return;
    job.running = true;
    job.nextRunAt = now + job.intervalMs;
    try {
      await job.onTick(now);
    } catch {
      // Isolate periodic job failures so other trigger consumers stay unaffected
    } finally {
      job.running = false;
      if (!this.closed && this.periodicJobs.get(job.id) === job) {
        const after = Date.now();
        if (job.nextRunAt <= after) {
          job.nextRunAt = after + job.intervalMs;
        }
        this.armSchedulerTimer();
      }
    }
  }

  private resolveWatchDir(targetPath: string): string | undefined {
    const trimmed = expandHomePath(targetPath);
    if (!trimmed) return undefined;
    try {
      const dirToWatch = existsSync(trimmed) && statSync(trimmed).isDirectory()
        ? trimmed
        : dirname(trimmed);
      if (!existsSync(dirToWatch)) return undefined;
      return resolve(dirToWatch);
    } catch {
      return undefined;
    }
  }

  private openDirWatcher(poolKey: string, dirPath: string, recursive: boolean): DirWatcherEntry | undefined {
    try {
      const watcher = fsWatch(dirPath, { persistent: false, recursive }, (eventType, rawFilename) => {
        const filename = typeof rawFilename === "string"
          ? rawFilename
          : rawFilename
            ? String(rawFilename)
            : undefined;
        this.handleDirEvent(poolKey, eventType, filename);
      });
      watcher.on("error", () => {
        if (this.dirWatchers.get(poolKey)?.watcher === watcher) {
          this.closeDirWatcher(poolKey, true);
        } else {
          try { watcher.close(); } catch { /* ignore */ }
        }
      });
      return {
        dirPath,
        recursive,
        inodeKey: readDirInodeKey(dirPath),
        watcher,
        subscribers: new Set<string>(),
      };
    } catch {
      return undefined;
    }
  }

  private refreshDirWatcherIfReplaced(poolKey: string, entry: DirWatcherEntry): void {
    const currentInode = readDirInodeKey(entry.dirPath);
    if (!currentInode) {
      this.closeDirWatcher(poolKey, true);
      return;
    }
    if (currentInode === entry.inodeKey) return;
    const reopened = this.openDirWatcher(poolKey, entry.dirPath, entry.recursive);
    if (!reopened) {
      this.closeDirWatcher(poolKey, true);
      return;
    }
    for (const subKey of entry.subscribers) {
      reopened.subscribers.add(subKey);
    }
    this.dirWatchers.set(poolKey, reopened);
    try { entry.watcher.close(); } catch { /* ignore */ }
  }

  private attachDirSubscriber(dirPath: string, requestedRecursive: boolean, subKey: string): string | undefined {
    const primaryKey = dirPoolKey(dirPath, requestedRecursive);
    let entry = this.dirWatchers.get(primaryKey);
    if (entry) {
      this.refreshDirWatcherIfReplaced(primaryKey, entry);
      entry = this.dirWatchers.get(primaryKey);
      if (entry) {
        entry.subscribers.add(subKey);
        return primaryKey;
      }
    }

    const opened = this.openDirWatcher(primaryKey, dirPath, requestedRecursive);
    if (opened) {
      opened.subscribers.add(subKey);
      this.dirWatchers.set(primaryKey, opened);
      return primaryKey;
    }

    if (!requestedRecursive) return undefined;

    // Platform/FS fallback when recursive fs.watch is unavailable
    const fallbackKey = dirPoolKey(dirPath, false);
    let fallbackEntry = this.dirWatchers.get(fallbackKey);
    if (fallbackEntry) {
      this.refreshDirWatcherIfReplaced(fallbackKey, fallbackEntry);
      fallbackEntry = this.dirWatchers.get(fallbackKey);
      if (fallbackEntry) {
        fallbackEntry.subscribers.add(subKey);
        return fallbackKey;
      }
    }

    const openedFallback = this.openDirWatcher(fallbackKey, dirPath, false);
    if (!openedFallback) return undefined;
    openedFallback.subscribers.add(subKey);
    this.dirWatchers.set(fallbackKey, openedFallback);
    return fallbackKey;
  }

  private handleDirEvent(poolKey: string, eventType: string, filename?: string): void {
    if (this.closed) return;
    const entry = this.dirWatchers.get(poolKey);
    if (!entry) return;
    for (const subKey of [...entry.subscribers]) {
      const sub = this.fileSubscriptions.get(subKey);
      if (!sub) continue;
      if (sub.onRawEvent) {
        try { sub.onRawEvent(eventType, filename); } catch { /* ignore */ }
      }
      if (this.closed || this.fileSubscriptions.get(subKey) !== sub) continue;
      if (sub.onChange) {
        if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
        sub.debounceTimer = setTimeout(() => {
          sub.debounceTimer = undefined;
          if (!this.closed && this.fileSubscriptions.get(subKey) === sub) {
            try { sub.onChange?.(); } catch { /* ignore */ }
          }
        }, sub.debounceMs);
        sub.debounceTimer.unref?.();
      }
    }
  }

  private removeFileSubscription(subKey: string): void {
    const sub = this.fileSubscriptions.get(subKey);
    if (!sub) return;
    if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
    this.fileSubscriptions.delete(subKey);
    const entry = this.dirWatchers.get(sub.poolKey);
    if (!entry) return;
    entry.subscribers.delete(subKey);
    if (entry.subscribers.size === 0) {
      this.closeDirWatcher(sub.poolKey, false);
    }
  }

  private closeDirWatcher(poolKey: string, notifyError: boolean): void {
    const entry = this.dirWatchers.get(poolKey);
    if (!entry) return;
    this.dirWatchers.delete(poolKey);
    try { entry.watcher.close(); } catch { /* ignore */ }
    const errorCallbacks: Array<() => void> = [];
    for (const subKey of entry.subscribers) {
      const sub = this.fileSubscriptions.get(subKey);
      if (!sub) continue;
      if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
      if (notifyError && sub.onError) errorCallbacks.push(sub.onError);
      this.fileSubscriptions.delete(subKey);
    }
    for (const cb of errorCallbacks) {
      try { cb(); } catch { /* ignore */ }
    }
  }
}
