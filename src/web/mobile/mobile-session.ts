import type { Snapshot } from "../../../packages/agent/protocol.ts";
import type { MobileRootTab } from "./mobile-helpers";
import type { MobileUploadedAttachment } from "./MobilePrimitives";

export interface MobileDraft {
  text: string;
  attachments: MobileUploadedAttachment[];
  attachmentsByDevice?: Record<string, MobileUploadedAttachment[]>;
  projectId?: string;
  ownerAgentId?: string;
  lastPrefilledText?: string;
}

// One instance per signed-in tab. The device boundary remounts, this survives
// switching computers. No draft text or files go into history or web storage.
export function createMobileSession() {
  return {
    tab: "tasks" as MobileRootTab,
    choosingWorkspaceOn: "",
    positions: new Map<string, number>(),
    drafts: new Map<string, MobileDraft>(),
    partnerSelections: new Map<string, string>(),
    partnerSnapshots: new Map<string, Snapshot>(),
  };
}

export type MobileSession = ReturnType<typeof createMobileSession>;

export function mobileDraftKey(deviceId: string, orgId: string | null, kind: "new" | "chat" | "task", id: string) {
  return JSON.stringify([deviceId, orgId, kind, id]);
}
