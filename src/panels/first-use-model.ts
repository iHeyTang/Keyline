import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import type { CloudDeviceView } from "../shared/cloud-presentation.ts";
import { isKeylineRuntime, isRuntimeProviderReady } from "./runtime-provider-picker.ts";

export interface ReturningAccount {
  name: string;
  deviceId: string;
  devices: CloudDeviceView[] | null;
  teamCount: number | null;
  syncCount: number | null;
  syncedAt?: number;
}

export function localEngines(providers: readonly RuntimeProviderRecord[]) {
  return providers.filter((p) => !isKeylineRuntime(p) && isRuntimeProviderReady(p));
}

export function otherComputers(account: { devices: CloudDeviceView[] | null; deviceId: string }) {
  return (account.devices ?? []).filter((d) => d.deviceId !== account.deviceId && !d.isCurrentDevice
    && !/web$/i.test(d.platform) && d.capabilities?.supportsWorkstation !== false);
}

export function needsAccountChoice(account: ReturningAccount) {
  // A failed check is distinct from an empty account. Don't silently start over.
  return account.syncCount !== 0 || account.teamCount !== 0
    || account.devices === null || otherComputers(account).length > 0;
}

type BackupPayload = { json: string } | { base64: string };
export interface BackupReview {
  fileName: string;
  payload: BackupPayload;
  summary: {
    counts: { projects: number; agents: number; memories: number; microTools: number };
    requiresPassphrase: boolean;
    exportedAt: number;
  };
}
export async function readBackupFile(file: File): Promise<BackupPayload> {
  if (/\.json$/i.test(file.name)) return { json: await file.text() };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks = [];
  for (let start = 0; start < bytes.length; start += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)));
  }
  return { base64: btoa(chunks.join("")) };
}

export type FirstUseRpc = <T>(method: string, args?: Record<string, unknown>) => Promise<T>;

export async function activateSync(rpc: FirstUseRpc, folder: string) {
  const config = folder ? { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: folder }
    : { provider: "keyline_cloud" };
  const previous = await rpc<{ provider: string; syncFolderPath?: string }>("workspace_sync_config_get");
  const check = await rpc<{ ok: boolean; deviceCount?: number; message: string }>(
    "workspace_sync_test_connection", { config },
  );
  if (!check.ok) throw new Error(check.message);
  if (folder && !check.deviceCount) return { noBackup: true, message: check.message };
  await rpc("workspace_sync_config_update", {
    config: { ...config, autoSyncEnabled: true, syncSecrets: false, preserveLocalPaths: true,
      preventAutomationDoubleRun: true, conflictMode: "merge_new" },
  });
  let result;
  try {
    // Pull before uploading anything from this installation.
    result = await rpc<{ ok: boolean; message: string }>("workspace_sync_run", { action: "pull" });
    if (!result.ok) throw new Error(result.message);
  } catch (error) {
    await rpc("workspace_sync_config_update", { config: previous });
    throw error;
  }
  return { noBackup: false, message: result.message };
}
