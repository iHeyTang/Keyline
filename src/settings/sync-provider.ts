import type { WorkspaceBackupSyncConfig } from "../../packages/agent/workspace-sync.ts";
import { tr } from "../shared/i18n";

export type SyncProviderId = WorkspaceBackupSyncConfig["provider"];
export type SyncStatus = Pick<WorkspaceBackupSyncConfig, "provider" | "autoSyncEnabled" | "lastSyncStatus">;

export function getProviderTitle(provider: SyncProviderId): string {
  switch (provider) {
    case "none": return tr("未开启", "Off");
    case "icloud": return "iCloud";
    case "nutstore": return tr("坚果云", "Nutstore");
    case "dropbox": return "Dropbox";
    case "self_hosted": return tr("自建云盘", "Self-Hosted");
    case "keyline_cloud": return tr("Keyline 官方云", "Keyline Cloud");
  }
}
