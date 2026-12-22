import type { RuntimeProviderRecord } from "../../packages/agent/protocol.ts";
import { isRemovedRuntime } from "../../packages/agent/runtime-catalog.ts";
import { otherComputers, type CloudDeviceView } from "../shared/cloud-presentation.ts";
import { isKeylineRuntime, isRuntimeProviderReady } from "./runtime-provider-picker.ts";

export interface ReturningAccount {
  name: string;
  deviceId: string;
  devices: CloudDeviceView[] | null;
  teamCount: number | null;
  userId: string;
  serverUrl: string;
}

export function localEngines(providers: readonly RuntimeProviderRecord[]) {
  return providers.filter((p) => !isKeylineRuntime(p) && isRuntimeProviderReady(p)
    && !isRemovedRuntime(p));
}

export function needsAccountChoice(account: ReturningAccount) {
  // A failed check is distinct from an empty account. Don't silently start over.
  return account.teamCount !== 0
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
