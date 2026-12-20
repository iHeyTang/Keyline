import type { InstalledTemplateRecord } from "../template-pack.ts";
import type { KeylinePluginRecord } from "./types.ts";

type InstalledPlugin = Pick<KeylinePluginRecord, "slug" | "packageInstallId" | "installedAt"> & {
  manifest: { version: string };
};

/** The same slug and version can be installed again from an unrelated source. */
export function matchesPluginAcquisition(record: InstalledTemplateRecord, plugin: InstalledPlugin): boolean {
  if (!record.entityIds.plugins?.includes(plugin.slug) && !record.previousEntityIds?.plugins?.includes(plugin.slug)) {
    return false;
  }
  const id = record.pluginInstallIds?.[plugin.slug];
  if (typeof id === "string" || plugin.packageInstallId) return id === plugin.packageInstallId;
  // Legacy packages keep their original timestamp across upgrades and toggles.
  return plugin.installedAt <= record.installedAt &&
    (record.templateKind !== "plugin" || record.version === plugin.manifest.version);
}
