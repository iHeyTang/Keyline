import type { DesktopContext } from "../../packages/sdk/index.js";

export type ContextSnapshot = Omit<DesktopContext, "selectedImage" | "selectedFiles"> & {
  contextId: string;
  browser?: import("../shared/browser-dispatch").BrowserDispatchTarget;
  selectedImage?: { id: string; name: string; type: string };
  selectedFiles?: { id: string; name: string; type?: string; size?: number }[];
  selectedFolders?: { id: string; name: string; path: string; entryCount: number }[];
};

export type ContextHandoffTarget = {
  kind: "agent";
  agentId?: string;
  channelId?: string;
  promptText?: string;
  sendImmediately?: boolean;
};

export interface ContextHandoff {
  target: ContextHandoffTarget;
  snapshot: ContextSnapshot;
}
