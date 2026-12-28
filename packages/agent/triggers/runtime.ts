import { existsSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { dirname, resolve } from "node:path";
import { expandHomePath } from "./adapters.ts";
import type { ConnectorEventObservation } from "./types.ts";

const DEFAULT_MAX_CONCURRENT_PROBES = 8;
const DEFAULT_MAX_SEEN_CONNECTOR_EVENTS = 512;
const DEFAULT_FILE_DEBOUNCE_MS = 350;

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
  onChange: () => void;
  debounceMs: number;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

interface DirWatcherEntry {
  watcher: FSWatcher;
  subscribers: Set<string>;
}

/**
 * Shared Trigger Runtime (Layer 1):
 * - Single connector inbound event bus with per-subscriber deduplication & error-propagation policy.
 * - Reference-counted fs.watch directory pool (multiple triggers on the same directory share 1 OS handle).
 * - Shared inflight probe deduplication & concurrency gate.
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

  syncFileSubscriptions(
    prefix: string,
    desired: ReadonlyArray<{ id: string; targetPath: string; onChange: () => void; debounceMs?: number }>,
  ): void {
    if (this.closed) return;
    const nextIds = new Set(desired.map((d) => `${prefix}:${d.id}`));

    for (const existingKey of [...this.fileSubscriptions.keys()]) {
      if (existingKey.startsWith(`${prefix}:`) && !nextIds.has(existingKey)) {
        this.removeFileSubscription(existingKey);
      }
    }

    for (const item of desired) {
      const key = `${prefix}:${item.id}`;
      const dirToWatch = this.resolveWatchDir(item.targetPath);
      if (!dirToWatch) {
        this.removeFileSubscription(key);
        continue;
      }
      const nextDebounce = Math.max(50, item.debounceMs ?? DEFAULT_FILE_DEBOUNCE_MS);
      const existing = this.fileSubscriptions.get(key);
      if (existing && existing.dirPath === dirToWatch) {
        existing.onChange = item.onChange;
        existing.debounceMs = nextDebounce;
        continue;
      }
      if (existing) {
        this.removeFileSubscription(key);
      }
      const sub: FileSubscription = {
        id: key,
        dirPath: dirToWatch,
        onChange: item.onChange,
        debounceMs: nextDebounce,
      };
      if (this.attachDirSubscriber(dirToWatch, key)) {
        this.fileSubscriptions.set(key, sub);
      }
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

  stop(): void {
    this.closed = true;
    for (const sub of this.fileSubscriptions.values()) {
      if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
    }
    this.fileSubscriptions.clear();
    for (const entry of this.dirWatchers.values()) {
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
    this.dirWatchers.clear();
    this.connectorSubscribers.clear();
    this.webhookHandlers.clear();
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

  private attachDirSubscriber(dirPath: string, subKey: string): boolean {
    let entry = this.dirWatchers.get(dirPath);
    if (!entry) {
      try {
        const watcher = fsWatch(dirPath, { persistent: false }, () => {
          this.handleDirEvent(dirPath);
        });
        watcher.on("error", () => {
          this.closeDirWatcher(dirPath);
        });
        entry = { watcher, subscribers: new Set<string>() };
        this.dirWatchers.set(dirPath, entry);
      } catch {
        return false;
      }
    }
    entry.subscribers.add(subKey);
    return true;
  }

  private handleDirEvent(dirPath: string): void {
    if (this.closed) return;
    const entry = this.dirWatchers.get(dirPath);
    if (!entry) return;
    for (const subKey of [...entry.subscribers]) {
      const sub = this.fileSubscriptions.get(subKey);
      if (!sub) continue;
      if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
      sub.debounceTimer = setTimeout(() => {
        sub.debounceTimer = undefined;
        if (!this.closed && this.fileSubscriptions.has(subKey)) {
          try { sub.onChange(); } catch { /* ignore */ }
        }
      }, sub.debounceMs);
      sub.debounceTimer.unref?.();
    }
  }

  private removeFileSubscription(subKey: string): void {
    const sub = this.fileSubscriptions.get(subKey);
    if (!sub) return;
    if (sub.debounceTimer) clearTimeout(sub.debounceTimer);
    this.fileSubscriptions.delete(subKey);
    const entry = this.dirWatchers.get(sub.dirPath);
    if (!entry) return;
    entry.subscribers.delete(subKey);
    if (entry.subscribers.size === 0) {
      this.closeDirWatcher(sub.dirPath);
    }
  }

  private closeDirWatcher(dirPath: string): void {
    const entry = this.dirWatchers.get(dirPath);
    if (!entry) return;
    try { entry.watcher.close(); } catch { /* ignore */ }
    this.dirWatchers.delete(dirPath);
    for (const subKey of entry.subscribers) {
      const sub = this.fileSubscriptions.get(subKey);
      if (sub?.debounceTimer) clearTimeout(sub.debounceTimer);
      this.fileSubscriptions.delete(subKey);
    }
  }
}
