import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { setProviderUis, type ProviderEntry } from "./provider-ui";

let loading: Promise<void> | undefined;
let revision = 0;
async function refresh(changed = false) {
  const id = ++revision;
  try {
    const records = await invoke<ProviderEntry[]>("agent_workspace_rpc", {
      method: "connector_provider_ui_list", args: {},
    });
    if (id === revision) setProviderUis(Array.isArray(records) ? records : []);
  } catch {
    // An invalidated descriptor can no longer authorize account actions.
    if (changed && id === revision) setProviderUis([]);
  }
}
export function syncProviderUis(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!loading) {
    window.addEventListener("focus", () => { void refresh(); });
    void listen("plugin-capabilities-changed", () => { void refresh(true); }).catch(() => {});
    // An unresponsive sidecar must not block either window from mounting.
    loading = new Promise<void>(resolve => {
      const timer = window.setTimeout(resolve, 1500);
      void refresh().finally(() => {
        window.clearTimeout(timer);
        resolve();
      });
    });
  }
  return loading;
}
