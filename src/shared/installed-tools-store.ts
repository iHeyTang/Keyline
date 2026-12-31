import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";

const EMPTY_TOOLS: readonly ToolRegistryRecord[] = Object.freeze([]);

export interface InstalledToolsStore {
  setCache(tools: readonly ToolRegistryRecord[]): void;
  invalidate(): void;
  ensureLoaded(): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly ToolRegistryRecord[];
  hasCache(): boolean;
}

export function createInstalledToolsStore(options: {
  canFetch: () => boolean;
  fetchTools: () => Promise<readonly ToolRegistryRecord[]>;
}): InstalledToolsStore {
  let cachedTools: readonly ToolRegistryRecord[] | null = null;
  let inflight: Promise<void> | null = null;
  let cacheEpoch = 0;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function ensureLoaded(): Promise<void> {
    if (!options.canFetch()) return Promise.resolve();
    if (cachedTools !== null) return Promise.resolve();
    if (inflight) return inflight;
    const reqEpoch = cacheEpoch;
    const currentPromise = options.fetchTools()
      .then((tools) => {
        // Ignore stale responses that resolved after a newer setCache() or invalidate().
        if (reqEpoch !== cacheEpoch) return;
        cachedTools = Array.isArray(tools) ? tools : EMPTY_TOOLS;
        notify();
      })
      .catch(() => {
        // On transient failure, leave cachedTools null (snapshot remains EMPTY_TOOLS)
        // and notify listeners so any cleared state is reflected cleanly.
        if (reqEpoch !== cacheEpoch) return;
        notify();
      })
      .finally(() => {
        if (inflight === currentPromise) {
          inflight = null;
        }
      });
    inflight = currentPromise;
    return currentPromise;
  }

  return {
    setCache(tools: readonly ToolRegistryRecord[]): void {
      cacheEpoch += 1;
      cachedTools = tools;
      inflight = null;
      notify();
    },
    invalidate(): void {
      cacheEpoch += 1;
      cachedTools = null;
      inflight = null;
      // Immediately notify subscribers so stale tool buttons hide before reload finishes.
      notify();
      if (listeners.size > 0) {
        void ensureLoaded();
      }
    },
    ensureLoaded,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): readonly ToolRegistryRecord[] {
      return cachedTools ?? EMPTY_TOOLS;
    },
    hasCache(): boolean {
      return cachedTools !== null;
    },
  };
}

const defaultStore = createInstalledToolsStore({
  canFetch: () => isTauri(),
  fetchTools: () => invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
    method: "tools_list",
    args: {},
  }),
});

export function setInstalledToolsCache(tools: readonly ToolRegistryRecord[]): void {
  defaultStore.setCache(tools);
}

export function invalidateInstalledToolsCache(): void {
  defaultStore.invalidate();
}

export function getInstalledToolsSnapshot(): readonly ToolRegistryRecord[] {
  return defaultStore.getSnapshot();
}

export function useInstalledTools(): readonly ToolRegistryRecord[] {
  const tools = useSyncExternalStore(
    defaultStore.subscribe,
    defaultStore.getSnapshot,
    () => EMPTY_TOOLS,
  );
  useEffect(() => {
    if (!defaultStore.hasCache()) {
      void defaultStore.ensureLoaded();
    }
  }, []);
  return tools;
}
