import { invoke, isTauri } from "@tauri-apps/api/core";
import type { BuiltinToolSyncItem, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { InstalledManifest } from "../extensions/installed-types";

let inflightSync: Promise<ToolRegistryRecord[] | null> | null = null;

/**
 * Sync all installed native Keyline extensions into the unified Agent `tool_registry`
 * so they are immediately discoverable from Launcher, Command Palette (⌘K), and Agent MCP.
 */
export function syncBuiltinExtensionsToToolRegistry(): Promise<ToolRegistryRecord[] | null> {
  if (!isTauri()) return Promise.resolve(null);
  if (inflightSync) return inflightSync;
  inflightSync = (async () => {
    try {
      const manifests = await invoke<InstalledManifest[]>("installed_keyline_extensions");
      if (!Array.isArray(manifests) || manifests.length === 0) return null;
      const items: BuiltinToolSyncItem[] = manifests.map((manifest) => ({
        id: manifest.id,
        title: manifest.title,
        description: manifest.keywords?.length
          ? manifest.keywords.slice(0, 6).join(" · ")
          : `Keyline 原生扩展（${manifest.id}）`,
        hasCustomView: true,
        permissions: Array.isArray(manifest.capabilities) ? [...manifest.capabilities] : [],
        enabled: true,
      }));
      return await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
        method: "tools_sync_builtins",
        args: { items },
      });
    } catch {
      return null;
    } finally {
      inflightSync = null;
    }
  })();
  return inflightSync;
}
