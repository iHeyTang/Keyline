import { useCallback, useEffect, useMemo, useRef } from "react";
import { cloudBridge } from "../cloud-bridge.ts";

type View = { kind: "workspace" }
  | { kind: "chat"; channelId: string }
  | { kind: "matter"; taskId: string; channelId?: string };

type Update = {
  channelId?: string;
  channelIds?: string[];
  matterIds?: string[];
};

export function affectsMobileView(view: View, payload: unknown): boolean {
  const update = payload as Update | undefined;
  if (view.kind === "workspace") return true;
  const matters = update?.matterIds;
  if (view.kind === "matter" && matters?.length) return matters.includes(view.taskId);
  const channels = update?.channelId ? [update.channelId] : update?.channelIds;
  if (channels?.length) return !view.channelId || channels.includes(view.channelId);
  // Unscoped events include reconnect, workstation presence and legacy hosts.
  return view.kind !== "chat" || !matters?.length;
}

type Read = (silent: boolean) => Promise<void>;

/** One in-flight read per view. An edit during a read always gets a trailing read. */
export function mobileRefreshQueue(read: Read, delay: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let queued: boolean | undefined;

  function now(silent = true): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (running) {
      queued = (queued ?? true) && silent;
      return running;
    }
    const drain = async () => {
      try {
        do {
          if (queued !== undefined) silent = queued;
          queued = undefined;
          await read(silent);
        } while (queued !== undefined);
      } finally {
        running = undefined;
      }
    };
    running = drain();
    return running;
  }
  function schedule() {
    if (timer !== undefined || queued !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void now();
    }, delay);
  }
  function cancel() {
    queued = undefined;
    clearTimeout(timer);
    timer = undefined;
  }
  return { now, schedule, cancel };
}

export function useMobileRefresh(view: View, active: boolean, read: Read, initialSilent = true) {
  const latest = useRef({ read, view, initialSilent });
  latest.current = { read, view, initialSilent };
  const queue = useRef<ReturnType<typeof mobileRefreshQueue> | undefined>(undefined);
  const kind = view.kind;
  // The channel for a task can become known only after its first read.
  const id = view.kind === "chat" ? view.channelId : view.kind === "matter" ? view.taskId : undefined;
  // Keep the same queue while covered by another page. A return during an older
  // in-flight read must fetch the latest state after that read, not reuse it.
  const updates = useMemo(() => mobileRefreshQueue(silent => latest.current.read(silent),
    kind === "workspace" ? 800 : kind === "chat" ? 300 : 500), [kind, id]);
  useEffect(() => {
    if (!active) return;
    queue.current = updates;
    const onChange = (payload: unknown) => {
      if (!document.hidden && affectsMobileView(latest.current.view, payload)) updates.schedule();
    };
    const resume = () => {
      if (document.hidden) updates.cancel();
      else void updates.now();
    };
    const off = [
      cloudBridge.addEventListener("cloud-workspace-updated", onChange),
      cloudBridge.addEventListener("conversation-updated", onChange),
      cloudBridge.addEventListener("agent-event", onChange),
    ];
    if (kind !== "chat") {
      off.push(cloudBridge.addEventListener("matter-updated", onChange));
      off.push(cloudBridge.addEventListener("learning-receipt", (payload: unknown) => {
        const rec = payload as { rootTaskId?: string } | undefined;
        if (latest.current.view.kind === "matter" && rec?.rootTaskId && rec.rootTaskId !== latest.current.view.taskId) {
          return;
        }
        if (!document.hidden) updates.schedule();
      }));
    }
    document.addEventListener("visibilitychange", resume);
    if (!document.hidden) void updates.now(latest.current.initialSilent);
    return () => {
      queue.current = undefined;
      updates.cancel();
      for (const unsubscribe of off) unsubscribe();
      document.removeEventListener("visibilitychange", resume);
    };
  }, [kind, active, updates]);
  const refresh = useCallback((silent = false) => queue.current?.now(silent) ?? Promise.resolve(), []);
  const schedule = useCallback(() => queue.current?.schedule(), []);
  return { refresh, schedule };
}
